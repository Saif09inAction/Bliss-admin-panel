import type {
  Attendance,
  AttendanceSettings,
  Employee,
  SalaryScheduleEntry,
  ShiftScheduleEntry,
} from "./types";
import {
  computeEarlyLeaveMinutes,
  computeLateMinutes,
  computeShiftWorkingHours,
  dateKey,
  daysInMonth,
  normalizeTime,
  timeToMinutes,
  type ShiftSource,
} from "./attendance-utils";
import {
  employeeShiftForDate,
  globalSettingsForDate,
} from "./shift-schedule";
import { monthlySalaryForDate } from "./salary-schedule";
import { addDaysIso, daysInclusive, calendarMonthBounds, payPeriodContainingDate } from "./pay-period-utils";

export type DayKind = "HOLIDAY" | "WORKING";
export type HolidayScope = "ALL" | "SELECTED";

/** Override stored in Firestore calendar_days/{yyyy-MM-dd} */
export interface CalendarDayOverride {
  date: string;
  kind: DayKind;
  /** ALL = every staff; SELECTED = only employeeIds */
  appliesTo: HolidayScope;
  /** Employee phones when appliesTo === SELECTED */
  employeeIds: string[];
  /** Optional shift for this working day (e.g. Sunday overtime). */
  dailySignInTime?: string;
  dailySignOutTime?: string;
}

export type OverrideMap = Map<string, CalendarDayOverride>;

/** Accept legacy Map<date, DayKind> or full override objects. */
export type OverrideSource =
  | OverrideMap
  | Map<string, DayKind>
  | Record<string, DayKind | CalendarDayOverride>;

export function parseCalendarOverride(
  date: string,
  data: Record<string, unknown>
): CalendarDayOverride | null {
  const kind = data.kind as DayKind;
  if (kind !== "HOLIDAY" && kind !== "WORKING") return null;
  const appliesTo =
    data.appliesTo === "SELECTED" ? "SELECTED" : "ALL";
  const employeeIds = Array.isArray(data.employeeIds)
    ? (data.employeeIds as unknown[])
        .map((x) => String(x).trim())
        .filter(Boolean)
    : [];
  const dailySignInTime =
    typeof data.dailySignInTime === "string" && data.dailySignInTime.trim()
      ? normalizeTime(data.dailySignInTime)
      : undefined;
  const dailySignOutTime =
    typeof data.dailySignOutTime === "string" && data.dailySignOutTime.trim()
      ? normalizeTime(data.dailySignOutTime)
      : undefined;
  return {
    date: (data.date as string) || date,
    kind,
    appliesTo,
    employeeIds,
    ...(dailySignInTime ? { dailySignInTime } : {}),
    ...(dailySignOutTime ? { dailySignOutTime } : {}),
  };
}

function defaultKindForDate(dateStr: string): DayKind {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = new Date(y, m - 1, d).getDay(); // 0 = Sunday
  return dow === 0 ? "HOLIDAY" : "WORKING";
}

export function lookupCalendarOverride(
  dateStr: string,
  overrides: OverrideSource
): CalendarDayOverride | null {
  const raw =
    overrides instanceof Map ? overrides.get(dateStr) : overrides[dateStr];
  if (!raw) return null;
  if (typeof raw === "string") {
    if (raw !== "HOLIDAY" && raw !== "WORKING") return null;
    return { date: dateStr, kind: raw, appliesTo: "ALL", employeeIds: [] };
  }
  return {
    date: raw.date || dateStr,
    kind: raw.kind,
    appliesTo: raw.appliesTo === "SELECTED" ? "SELECTED" : "ALL",
    employeeIds: raw.employeeIds || [],
    dailySignInTime: raw.dailySignInTime,
    dailySignOutTime: raw.dailySignOutTime,
  };
}

export function isSundayDate(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).getDay() === 0;
}

/**
 * Resolve holiday/working for a date.
 * Pass employeePhone for per-employee holidays; omit for global calendar view
 * (SELECTED holidays still show as holiday on the calendar).
 */
export function resolveDayKind(
  dateStr: string,
  overrides: OverrideSource,
  employeePhone?: string
): DayKind {
  const override = lookupCalendarOverride(dateStr, overrides);
  if (!override) return defaultKindForDate(dateStr);

  if (override.appliesTo === "ALL" || !employeePhone) {
    return override.kind;
  }

  const listed = override.employeeIds.some(
    (id) => id === employeePhone || id.toLowerCase() === employeePhone.toLowerCase()
  );
  if (listed) return override.kind;
  // Selected holiday/working does not apply to this employee → default rule
  return defaultKindForDate(dateStr);
}

export function isWorkingDay(
  dateStr: string,
  overrides: OverrideSource,
  employeePhone?: string
): boolean {
  return resolveDayKind(dateStr, overrides, employeePhone) === "WORKING";
}

export type EarnedOffKind = "sunday" | "holiday" | "sunday-holiday";

/** Paid Sunday, admin holiday, or both — used to mark the day in the breakdown. */
export function earnedOffKind(
  dateStr: string,
  overrides: OverrideSource,
  employeePhone?: string
): EarnedOffKind | undefined {
  if (resolveDayKind(dateStr, overrides, employeePhone) !== "HOLIDAY") return undefined;
  const sunday = isSundayDate(dateStr);
  const override = lookupCalendarOverride(dateStr, overrides);
  let adminHoliday = false;
  if (override?.kind === "HOLIDAY") {
    if (override.appliesTo === "ALL" || !employeePhone) adminHoliday = true;
    else {
      adminHoliday = override.employeeIds.some(
        (id) => id === employeePhone || id.toLowerCase() === employeePhone.toLowerCase()
      );
    }
  }
  if (sunday && adminHoliday) return "sunday-holiday";
  if (sunday) return "sunday";
  return "holiday";
}

/** Sunday / admin holiday — paid as a full present day (no punch needed). */
export function isPaidOffDay(
  dateStr: string,
  overrides: OverrideSource,
  employeePhone?: string
): boolean {
  return resolveDayKind(dateStr, overrides, employeePhone) === "HOLIDAY";
}

export function overrideAppliesToAll(override: CalendarDayOverride | null): boolean {
  return !override || override.appliesTo === "ALL";
}

/**
 * Per-staff shift if set, otherwise company default.
 * When date is passed, calendar-day or Sunday shift times apply (unless staff has custom shift).
 */
export function resolveShiftSettings(
  employee: ShiftSource,
  global: AttendanceSettings,
  date?: string,
  overrides?: OverrideSource,
  employeePhone?: string
): AttendanceSettings {
  const globalBase = date ? globalSettingsForDate(global, date) : global;

  const empShiftOnDate =
    date && employee
      ? employeeShiftForDate(employee, date, employee.shiftHistory)
      : null;
  const hasEmployeeShift = Boolean(
    empShiftOnDate ||
      employee?.dailySignInTime?.trim() ||
      employee?.dailySignOutTime?.trim()
  );

  let base: AttendanceSettings;
  if (!hasEmployeeShift) {
    base = globalBase;
  } else if (empShiftOnDate) {
    base = {
      ...globalBase,
      dailySignInTime: empShiftOnDate.dailySignInTime,
      dailySignOutTime: empShiftOnDate.dailySignOutTime,
    };
  } else {
    base = {
      ...globalBase,
      dailySignInTime: normalizeTime(employee!.dailySignInTime?.trim() || globalBase.dailySignInTime),
      dailySignOutTime: normalizeTime(employee!.dailySignOutTime?.trim() || globalBase.dailySignOutTime),
    };
  }

  if (!date) return base;

  const hasCustomEmployeeShift = Boolean(
    employee?.shiftHistory?.length ||
      employee?.dailySignInTime?.trim() ||
      employee?.dailySignOutTime?.trim()
  );
  if (hasCustomEmployeeShift) return base;

  if (!isWorkingDay(date, overrides ?? new Map(), employeePhone)) return base;

  const ov = lookupCalendarOverride(date, overrides ?? new Map());
  if (ov?.dailySignInTime || ov?.dailySignOutTime) {
    return {
      dailySignInTime: normalizeTime(ov.dailySignInTime || base.dailySignInTime),
      dailySignOutTime: normalizeTime(ov.dailySignOutTime || base.dailySignOutTime),
    };
  }

  if (isSundayDate(date) && (globalBase.sundaySignInTime || globalBase.sundaySignOutTime)) {
    return {
      dailySignInTime: normalizeTime(globalBase.sundaySignInTime || base.dailySignInTime),
      dailySignOutTime: normalizeTime(globalBase.sundaySignOutTime || base.dailySignOutTime),
    };
  }

  return base;
}

/** Shift length in minutes (supports overnight shifts). Admin-set sign-in/out. */
export function shiftMinutes(settings: AttendanceSettings): number {
  const start = timeToMinutes(normalizeTime(settings.dailySignInTime));
  const end = timeToMinutes(normalizeTime(settings.dailySignOutTime));
  if (start == null || end == null) return 8 * 60;
  let mins = end - start;
  if (mins <= 0) mins += 24 * 60;
  return Math.max(mins, 1);
}

/** Calendar days in month (31 for July, 30 for June, 28/29 Feb). */
export function calendarDaysInMonth(year: number, month: number): number {
  return Math.max(daysInMonth(year, month), 1);
}

export function countWorkingDaysInRange(
  start: string,
  end: string,
  overrides: OverrideSource,
  employeePhone?: string
): number {
  if (!start || !end || end < start) return 1;
  let count = 0;
  let cursor = start;
  while (cursor <= end) {
    if (isWorkingDay(cursor, overrides, employeePhone)) count++;
    cursor = addDaysIso(cursor, 1);
  }
  return Math.max(count, 1);
}

export function countWorkingDaysInMonth(
  year: number,
  month: number,
  overrides: OverrideSource,
  upToDate?: string,
  employeePhone?: string
): number {
  const total = daysInMonth(year, month);
  const start = dateKey(year, month, 1);
  const end =
    upToDate && upToDate < dateKey(year, month, total)
      ? upToDate
      : dateKey(year, month, total);
  return countWorkingDaysInRange(start, end, overrides, employeePhone);
}

export function formatDurationMinutes(totalMinutes: number): string {
  if (totalMinutes <= 0) return "0 min";
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h > 0 && m > 0) return `${h} hr ${m} min`;
  if (h > 0) return `${h} hr`;
  return `${m} min`;
}

export type DayDeduction = {
  date: string;
  lateMinutes: number;
  earlyMinutes: number;
  lostMinutes: number;
  amount: number;
  note: string;
};

export type MonthDeductionSummary = {
  /** Days in the calendar month (28–31). Used for ₹/day and ₹/hour. */
  calendarDays: number;
  workingDays: number;
  shiftMinutes: number;
  perMinuteRate: number;
  totalLateMinutes: number;
  totalEarlyMinutes: number;
  totalLostMinutes: number;
  totalDeduction: number;
  netSalary: number;
  days: DayDeduction[];
};

/**
 * Deduct salary for late arrival + early leave within a join-based pay period.
 * Rates = monthlySalary ÷ (days in pay period × shift minutes).
 */
export function computePeriodDeductions(
  monthlySalary: number,
  periodStart: string,
  periodEnd: string,
  records: Attendance[],
  settings: AttendanceSettings,
  overrides: OverrideSource,
  employeePhone?: string,
  employeeShift?: ShiftSource
): MonthDeductionSummary {
  const byDate = new Map(records.map((r) => [r.date, r]));
  const calendarDays = Math.max(daysInclusive(periodStart, periodEnd), 1);
  const workingDays = countWorkingDaysInRange(
    periodStart,
    periodEnd,
    overrides,
    employeePhone
  );
  const shiftMins = shiftMinutes(settings);
  const perMinuteRate =
    monthlySalary > 0 ? monthlySalary / (calendarDays * shiftMins) : 0;

  const days: DayDeduction[] = [];
  let totalLate = 0;
  let totalEarly = 0;

  let cursor = periodStart;
  while (cursor <= periodEnd) {
    const key = cursor;
    cursor = addDaysIso(cursor, 1);
    if (!isWorkingDay(key, overrides, employeePhone)) continue;

    const rec = byDate.get(key);
    if (rec?.dayCredit === "FULL" || rec?.dayCredit === "HALF" || rec?.dayCredit === "ABSENT")
      continue;
    if (!rec?.signInTime) continue;

    const dayShift = resolveShiftSettings(
      employeeShift,
      settings,
      key,
      overrides,
      employeePhone
    );
    const late = computeLateMinutes(rec.signInTime, dayShift.dailySignInTime);
    const early = computeEarlyLeaveMinutes(rec.signOutTime, dayShift.dailySignOutTime);
    const lost = late + early;
    if (lost <= 0) continue;

    const amount = Math.round(lost * perMinuteRate * 100) / 100;
    const parts: string[] = [];
    if (late > 0) parts.push(`${formatDurationMinutes(late)} late`);
    if (early > 0) parts.push(`${formatDurationMinutes(early)} early`);

    days.push({
      date: key,
      lateMinutes: late,
      earlyMinutes: early,
      lostMinutes: lost,
      amount,
      note: parts.join(" · "),
    });
    totalLate += late;
    totalEarly += early;
  }

  const totalLost = totalLate + totalEarly;
  const totalDeduction = Math.round(totalLost * perMinuteRate * 100) / 100;
  const netSalary = Math.max(0, Math.round((monthlySalary - totalDeduction) * 100) / 100);

  return {
    calendarDays,
    workingDays,
    shiftMinutes: shiftMins,
    perMinuteRate,
    totalLateMinutes: totalLate,
    totalEarlyMinutes: totalEarly,
    totalLostMinutes: totalLost,
    totalDeduction,
    netSalary,
    days: days.sort((a, b) => b.date.localeCompare(a.date)),
  };
}

/** @deprecated use computePeriodDeductions */
export function computeMonthDeductions(
  monthlySalary: number,
  year: number,
  month: number,
  records: Attendance[],
  settings: AttendanceSettings,
  overrides: OverrideSource,
  employeePhone?: string
): MonthDeductionSummary {
  const start = dateKey(year, month, 1);
  const end = dateKey(year, month, daysInMonth(year, month));
  return computePeriodDeductions(
    monthlySalary,
    start,
    end,
    records,
    settings,
    overrides,
    employeePhone
  );
}

export type EarnedDay = {
  date: string;
  dayFactor: number;
  workingHours: number;
  dayGross: number;
  lateMinutes: number;
  earlyMinutes: number;
  lostMinutes: number;
  lateDeduction: number;
  earlyDeduction: number;
  deduction: number;
  dayNet: number;
  /** Set when the day is a paid Sunday and/or an admin holiday. */
  offKind?: EarnedOffKind;
  /** Admin marked this day present without using the clock. */
  adminMark?: "FULL" | "HALF";
  /** Admin chose not to count this day's pay in the salary total. */
  payExcluded?: boolean;
};

export type EarnedSalarySummary = {
  periodStart: string;
  periodEnd: string;
  /** Days in the join-based pay period (e.g. 8 Aug – 7 Sep). */
  daysInPeriod: number;
  /** @deprecated alias for daysInPeriod */
  calendarDaysInMonth: number;
  workingDaysInMonth: number;
  shiftMinutes: number;
  perDayRate: number;
  perHourRate: number;
  perMinuteRate: number;
  daysWorked: number;
  grossEarned: number;
  totalLateMinutes: number;
  totalEarlyMinutes: number;
  totalLostMinutes: number;
  totalDeduction: number;
  earnedNet: number;
  fullMonthNet: number;
  days: EarnedDay[];
};

/**
 * Prorate monthly salary across the join-based pay period (join date → day before next anniversary).
 * Working days need a punch or admin credit. Sundays / admin OFF days are paid as present.
 */
export function computeEarnedSalary(opts: {
  monthlySalary: number;
  periodStart: string;
  periodEnd: string;
  asOfDate: string;
  records: Attendance[];
  settings: AttendanceSettings;
  overrides: OverrideSource;
  employeePhone?: string;
  employeeShift?: ShiftSource;
  /** When set, each day uses the salary in effect on that date. */
  salaryHistory?: SalaryScheduleEntry[];
  /** ISO dates whose pay is left out of this total. */
  excludedDates?: string[];
}): EarnedSalarySummary {
  const {
    monthlySalary,
    periodStart,
    periodEnd,
    asOfDate,
    records,
    settings,
    overrides,
    employeePhone,
    employeeShift,
    salaryHistory,
    excludedDates,
  } = opts;

  const daysInPeriod = Math.max(daysInclusive(periodStart, periodEnd), 1);
  const excluded = new Set(excludedDates || []);
  const workingDaysInMonth = countWorkingDaysInRange(
    periodStart,
    periodEnd,
    overrides,
    employeePhone
  );
  const shiftMins = shiftMinutes(settings);
  const fallbackPerDay = monthlySalary > 0 ? monthlySalary / daysInPeriod : 0;

  const until = asOfDate < periodEnd ? asOfDate : periodEnd;

  const byDate = new Map(records.map((r) => [r.date, r]));
  const days: EarnedDay[] = [];
  let totalLate = 0;
  let totalEarly = 0;
  let grossEarned = 0;
  let totalDeduction = 0;
  let rateSum = 0;
  let rateDays = 0;
  let excludedGross = 0;
  let excludedDeduction = 0;

  const mayEarn =
    monthlySalary > 0 || (salaryHistory?.some((h) => h.monthlySalary > 0) ?? false);

  if (until >= periodStart && mayEarn) {
    let cursor = periodStart;
    while (cursor <= periodEnd) {
      const key = cursor;
      cursor = addDaysIso(cursor, 1);
      if (key < periodStart || key > until) continue;

      const daySalary = monthlySalaryForDate(monthlySalary, salaryHistory, key);
      if (daySalary <= 0) continue;

      const perDayRate = daySalary / daysInPeriod;
      const dayShift = resolveShiftSettings(
        employeeShift,
        settings,
        key,
        overrides,
        employeePhone
      );
      const dayShiftMins = shiftMinutes(dayShift);
      const perMinuteRate = daySalary / (daysInPeriod * dayShiftMins);

      const paidOff = isPaidOffDay(key, overrides, employeePhone);
      const rec = byDate.get(key);
      const credit = rec?.dayCredit;
      const hasPunch = Boolean(rec?.signInTime);

      // Admin-marked absent is unpaid even if they punched.
      if (!paidOff && credit === "ABSENT") continue;
      // OFF / Sunday → paid present. Working day → need punch or admin credit.
      if (!paidOff && !hasPunch && credit !== "FULL" && credit !== "HALF") continue;

      const dayFactor = !paidOff && credit === "HALF" ? 0.5 : 1;
      const late =
        paidOff || credit === "FULL" || credit === "HALF"
          ? 0
          : computeLateMinutes(rec!.signInTime, dayShift.dailySignInTime);
      const early =
        paidOff || credit === "FULL" || credit === "HALF"
          ? 0
          : computeEarlyLeaveMinutes(rec!.signOutTime, dayShift.dailySignOutTime);
      const lost = late + early;
      const lateDeduction = Math.round(late * perMinuteRate * 100) / 100;
      const earlyDeduction = Math.round(early * perMinuteRate * 100) / 100;
      const deduction = lateDeduction + earlyDeduction;
      const dayGross = Math.round(perDayRate * dayFactor * 100) / 100;
      const dayNet = Math.max(0, Math.round((dayGross - deduction) * 100) / 100);

      const workingHours =
        rec?.signInTime && rec?.signOutTime
          ? computeShiftWorkingHours(
              rec.signInTime,
              rec.signOutTime,
              dayShift.dailySignInTime,
              dayShift.dailySignOutTime
            )
          : 0;

      days.push({
        date: key,
        dayFactor,
        workingHours,
        dayGross,
        lateMinutes: late,
        earlyMinutes: early,
        lostMinutes: lost,
        lateDeduction,
        earlyDeduction,
        deduction,
        dayNet,
        offKind: paidOff ? earnedOffKind(key, overrides, employeePhone) : undefined,
        adminMark: credit === "FULL" || credit === "HALF" ? credit : undefined,
        payExcluded: excluded.has(key),
      });

      if (excluded.has(key)) {
        excludedGross += dayGross;
        excludedDeduction += deduction;
        continue;
      }

      grossEarned += dayGross;
      totalDeduction += deduction;
      totalLate += late;
      totalEarly += early;
      rateSum += perDayRate;
      rateDays++;
    }
  }

  const avgPerDay = rateDays > 0 ? rateSum / rateDays : fallbackPerDay;

  const fullMonthDeductions = computePeriodDeductions(
    monthlySalary,
    periodStart,
    periodEnd,
    records,
    settings,
    overrides,
    employeePhone,
    employeeShift
  );

  const earnedNet = Math.max(0, Math.round((grossEarned - totalDeduction) * 100) / 100);

  return {
    periodStart,
    periodEnd,
    daysInPeriod,
    calendarDaysInMonth: daysInPeriod,
    workingDaysInMonth,
    shiftMinutes: shiftMins,
    perDayRate: Math.round(avgPerDay * 100) / 100,
    perHourRate: Math.round((avgPerDay / Math.max(shiftMins, 1)) * 60 * 100) / 100,
    perMinuteRate: avgPerDay / Math.max(shiftMins, 1),
    daysWorked: days.filter((d) => !d.payExcluded).length,
    grossEarned: Math.round(grossEarned * 100) / 100,
    totalLateMinutes: totalLate,
    totalEarlyMinutes: totalEarly,
    totalLostMinutes: totalLate + totalEarly,
    totalDeduction: Math.round(totalDeduction * 100) / 100,
    earnedNet,
    fullMonthNet: Math.max(
      0,
      Math.round((fullMonthDeductions.netSalary - excludedGross + excludedDeduction) * 100) / 100
    ),
    days: days.sort((a, b) => b.date.localeCompare(a.date)),
  };
}

/**
 * Earned salary for a calendar month — counts every day in that month that
 * belongs to a join-based pay period. Working days need punch/credit;
 * Sundays / admin OFF days are paid as present.
 */
export function computeEarnedSalaryForCalendarMonth(opts: {
  monthlySalary: number;
  joinDate: string;
  year: number;
  month: number;
  asOfDate: string;
  records: Attendance[];
  settings: AttendanceSettings;
  overrides: OverrideSource;
  employeePhone?: string;
  employeeShift?: ShiftSource;
  /** When set, each day uses the salary in effect on that date. */
  salaryHistory?: SalaryScheduleEntry[];
}): EarnedSalarySummary {
  const {
    monthlySalary,
    joinDate,
    year,
    month,
    asOfDate,
    records,
    settings,
    overrides,
    employeePhone,
    employeeShift,
    salaryHistory,
  } = opts;

  const { start: monthStart, end: monthEnd } = calendarMonthBounds(year, month);
  const daysInPeriod = Math.max(daysInclusive(monthStart, monthEnd), 1);
  const workingDaysInMonth = countWorkingDaysInRange(
    monthStart,
    monthEnd,
    overrides,
    employeePhone
  );
  const shiftMins = shiftMinutes(settings);
  const until = asOfDate < monthEnd ? asOfDate : monthEnd;

  const byDate = new Map(records.map((r) => [r.date, r]));
  const days: EarnedDay[] = [];
  let totalLate = 0;
  let totalEarly = 0;
  let grossEarned = 0;
  let totalDeduction = 0;
  let fullMonthGross = 0;
  let paidDaySlots = 0;

  const mayEarn =
    monthlySalary > 0 || (salaryHistory?.some((h) => h.monthlySalary > 0) ?? false);

  if (until >= monthStart && mayEarn) {
    let cursor = monthStart;
    while (cursor <= monthEnd) {
      const key = cursor;
      cursor = addDaysIso(cursor, 1);

      const dayPeriod = payPeriodContainingDate(joinDate, key);
      if (!dayPeriod) continue;

      const daySalary = monthlySalaryForDate(monthlySalary, salaryHistory, key);
      if (daySalary <= 0) continue;

      const periodDays = Math.max(daysInclusive(dayPeriod.start, dayPeriod.end), 1);
      const perDayRate = daySalary / periodDays;
      const dayShift = resolveShiftSettings(
        employeeShift,
        settings,
        key,
        overrides,
        employeePhone
      );
      const dayShiftMins = shiftMinutes(dayShift);
      const perMinuteRate = daySalary / (periodDays * dayShiftMins);

      // Working + paid OFF days both contribute to a perfect-month total.
      fullMonthGross += perDayRate;
      paidDaySlots++;

      if (key > until) continue;

      const paidOff = isPaidOffDay(key, overrides, employeePhone);
      const rec = byDate.get(key);
      const credit = rec?.dayCredit;
      const hasPunch = Boolean(rec?.signInTime);
      if (!paidOff && credit === "ABSENT") continue;
      if (!paidOff && !hasPunch && credit !== "FULL" && credit !== "HALF") continue;

      const dayFactor = !paidOff && credit === "HALF" ? 0.5 : 1;
      const late =
        paidOff || credit === "FULL" || credit === "HALF"
          ? 0
          : computeLateMinutes(rec!.signInTime, dayShift.dailySignInTime);
      const early =
        paidOff || credit === "FULL" || credit === "HALF"
          ? 0
          : computeEarlyLeaveMinutes(rec!.signOutTime, dayShift.dailySignOutTime);
      const lateDeduction = Math.round(late * perMinuteRate * 100) / 100;
      const earlyDeduction = Math.round(early * perMinuteRate * 100) / 100;
      const deduction = lateDeduction + earlyDeduction;
      const dayGross = Math.round(perDayRate * dayFactor * 100) / 100;
      const workingHours =
        rec?.signInTime && rec?.signOutTime
          ? computeShiftWorkingHours(
              rec.signInTime,
              rec.signOutTime,
              dayShift.dailySignInTime,
              dayShift.dailySignOutTime
            )
          : 0;

      days.push({
        date: key,
        dayFactor,
        workingHours,
        dayGross,
        lateMinutes: late,
        earlyMinutes: early,
        lostMinutes: late + early,
        lateDeduction,
        earlyDeduction,
        deduction,
        dayNet: Math.max(0, Math.round((dayGross - deduction) * 100) / 100),
      });

      grossEarned += dayGross;
      totalDeduction += deduction;
      totalLate += late;
      totalEarly += early;
    }
  }

  const earnedNet = Math.max(0, Math.round((grossEarned - totalDeduction) * 100) / 100);
  const avgPerDay =
    paidDaySlots > 0 ? fullMonthGross / paidDaySlots : monthlySalary / daysInPeriod;

  return {
    periodStart: monthStart,
    periodEnd: monthEnd,
    daysInPeriod,
    calendarDaysInMonth: daysInPeriod,
    workingDaysInMonth,
    shiftMinutes: shiftMins,
    perDayRate: Math.round(avgPerDay * 100) / 100,
    perHourRate: Math.round((avgPerDay / shiftMins) * 60 * 100) / 100,
    perMinuteRate: avgPerDay / shiftMins,
    daysWorked: days.length,
    grossEarned: Math.round(grossEarned * 100) / 100,
    totalLateMinutes: totalLate,
    totalEarlyMinutes: totalEarly,
    totalLostMinutes: totalLate + totalEarly,
    totalDeduction: Math.round(totalDeduction * 100) / 100,
    earnedNet,
    fullMonthNet: Math.round(fullMonthGross * 100) / 100,
    days: days.sort((a, b) => b.date.localeCompare(a.date)),
  };
}
