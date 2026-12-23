import type {
  EmployeeLunchSettings,
  LunchAuditEntry,
  LunchAuditLog,
  LunchLocation,
  LunchRecord,
  LunchRecordStatus,
} from "./types";
import { todayStr } from "./csv";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // UTC+05:30

export type TodayLunchStatus = "NOT_STARTED" | "IN_PROGRESS" | "COMPLETED";

export interface TimeDiffInfo {
  /** Signed difference in minutes: negative = early, 0 = on time, positive = late */
  minutes: number;
  kind: "EARLY" | "LATE" | "ON_TIME";
  label: string;
}

export function normalizeScheduleTime(value?: string | null): string {
  if (!value?.trim()) return "";
  const trimmed = value.trim();
  const ampm = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (ampm) {
    let h = Number(ampm[1]) % 12;
    if (/pm/i.test(ampm[4])) h += 12;
    return `${String(h).padStart(2, "0")}:${ampm[2]}`;
  }
  const hm = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  return "";
}

export function timeToMinutesOfDay(hhmm?: string | null): number | null {
  const norm = normalizeScheduleTime(hhmm);
  if (!norm) return null;
  const [h, m] = norm.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

export function isValidScheduleRange(start?: string, end?: string): boolean {
  const s = timeToMinutesOfDay(start);
  const e = timeToMinutesOfDay(end);
  if (s == null || e == null) return false;
  return e > s;
}

/** Display "14:00" as "2:00 PM". */
export function formatScheduleTime(hhmm?: string | null): string {
  const norm = normalizeScheduleTime(hhmm);
  if (!norm) return "—";
  const [h24, m] = norm.split(":").map(Number);
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${period}`;
}

/** Display "14:00", "15:00" as "2:00 PM - 3:00 PM". */
export function formatScheduleRange(start?: string | null, end?: string | null): string {
  const s = normalizeScheduleTime(start);
  const e = normalizeScheduleTime(end);
  if (!s || !e) return "Not assigned";
  return `${formatScheduleTime(s)} - ${formatScheduleTime(e)}`;
}

/** Format epoch ms as "1:57 PM" in IST. */
export function formatLunchTimestamp(epochMs?: number | null): string {
  if (!epochMs) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(epochMs));
}

/** Convert epoch ms to "HH:mm" (IST) for `<input type="time">`. */
export function timeInputValueFromEpoch(epochMs?: number | null): string {
  if (!epochMs) return "";
  const d = new Date(epochMs + IST_OFFSET_MS);
  const h = String(d.getUTCHours()).padStart(2, "0");
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

/** Build an IST epoch ms from "YYYY-MM-DD" and "HH:mm". */
export function parseEpochFromDateAndTime(lunchDate: string, hhmm: string): number | null {
  const dateMatch = lunchDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const norm = normalizeScheduleTime(hhmm);
  if (!dateMatch || !norm) return null;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const [hour, minute] = norm.split(":").map(Number);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - IST_OFFSET_MS;
  return Number.isFinite(utcMs) ? utcMs : null;
}

/** Format "YYYY-MM-DD" as Day name (e.g. "Monday"). */
export function formatLunchDay(lunchDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(lunchDate)) return "";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
  }).format(new Date(`${lunchDate}T12:00:00+05:30`));
}

/** Format "YYYY-MM-DD" as "21 December 2026". */
export function formatLunchDateLong(lunchDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(lunchDate)) return lunchDate;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(`${lunchDate}T12:00:00+05:30`));
}

/** Format integer minutes as "1 hour 5 minutes", "45 minutes", etc. */
export function formatLunchDuration(totalMinutes?: number | null): string {
  if (totalMinutes == null || Number.isNaN(totalMinutes)) return "—";
  const mins = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) {
    return `${m} ${m === 1 ? "minute" : "minutes"}`;
  }
  if (m === 0) {
    return `${h} ${h === 1 ? "hour" : "hours"}`;
  }
  return `${h} ${h === 1 ? "hour" : "hours"} ${m} ${m === 1 ? "minute" : "minutes"}`;
}

/** Format live elapsed time as "HH:MM:SS" or "MM:SS". */
export function formatLiveElapsed(startEpochMs: number, nowEpochMs: number): string {
  const totalSec = Math.max(0, Math.floor((nowEpochMs - startEpochMs) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  }
  return `${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

/** Calculate minute difference between actual epoch timestamp and scheduled "HH:mm" on lunchDate. */
export function computeTimeDifference(
  actualEpochMs: number | null | undefined,
  lunchDate: string,
  scheduledHhmm: string | null | undefined
): TimeDiffInfo | null {
  if (!actualEpochMs) return null;
  const scheduledEpoch = parseEpochFromDateAndTime(lunchDate, scheduledHhmm || "");
  if (scheduledEpoch == null) return null;

  // Compare at minute precision so e.g. 2:00:45 PM vs 2:00 PM is "On time"
  const actualMinute = Math.floor(actualEpochMs / 60000);
  const scheduledMinute = Math.floor(scheduledEpoch / 60000);
  const diff = actualMinute - scheduledMinute;

  if (diff === 0) {
    return { minutes: 0, kind: "ON_TIME", label: "On time" };
  }
  const abs = Math.abs(diff);
  const unit = abs === 1 ? "minute" : "minutes";
  if (diff < 0) {
    return { minutes: diff, kind: "EARLY", label: `${abs} ${unit} early` };
  }
  return { minutes: diff, kind: "LATE", label: `${abs} ${unit} late` };
}

/** Duration in rounded whole minutes between start and end timestamps. */
export function computeDurationMinutes(
  startEpochMs?: number | null,
  endEpochMs?: number | null
): number | null {
  if (!startEpochMs || !endEpochMs) return null;
  const diffMs = endEpochMs - startEpochMs;
  if (diffMs < 0) return 0;
  return Math.round(diffMs / 60000);
}

/** Google Maps link for a captured lunch location. */
export function mapsUrlForLunchLocation(loc?: LunchLocation | null): string | null {
  if (
    !loc ||
    loc.status !== "CAPTURED" ||
    typeof loc.latitude !== "number" ||
    typeof loc.longitude !== "number" ||
    Number.isNaN(loc.latitude) ||
    Number.isNaN(loc.longitude)
  ) {
    return null;
  }
  return `https://www.google.com/maps?q=${loc.latitude},${loc.longitude}`;
}

/** Summarize an employee's lunch status and duration for a given date (defaults to today IST). */
export function getDayLunchSummary(
  records: LunchRecord[],
  date = todayStr(),
  nowEpochMs = Date.now()
): {
  status: TodayLunchStatus;
  activeRecord: LunchRecord | null;
  latestRecord: LunchRecord | null;
  totalCompletedMinutes: number;
  displayDurationMinutes: number | null;
  sessionCount: number;
} {
  // Any active session across dates keeps the employee shown as Currently on Lunch
  const anyActive = records.find((r) => r.status === "IN_PROGRESS" && !r.actualEndTime) || null;
  const todayRecords = records
    .filter((r) => r.lunchDate === date)
    .sort((a, b) => b.actualStartTime - a.actualStartTime);

  const completedToday = todayRecords.filter((r) => r.status === "COMPLETED");
  const totalCompletedMinutes = completedToday.reduce((sum, r) => {
    const dur =
      typeof r.totalDuration === "number"
        ? r.totalDuration
        : computeDurationMinutes(r.actualStartTime, r.actualEndTime) ?? 0;
    return sum + dur;
  }, 0);

  if (anyActive) {
    const activeElapsed = Math.max(0, Math.round((nowEpochMs - anyActive.actualStartTime) / 60000));
    const sameDayExtra = anyActive.lunchDate === date ? totalCompletedMinutes : 0;
    return {
      status: "IN_PROGRESS",
      activeRecord: anyActive,
      latestRecord: anyActive,
      totalCompletedMinutes,
      displayDurationMinutes: sameDayExtra + activeElapsed,
      sessionCount: todayRecords.length,
    };
  }

  if (completedToday.length > 0) {
    return {
      status: "COMPLETED",
      activeRecord: null,
      latestRecord: completedToday[0],
      totalCompletedMinutes,
      displayDurationMinutes: totalCompletedMinutes,
      sessionCount: todayRecords.length,
    };
  }

  return {
    status: "NOT_STARTED",
    activeRecord: null,
    latestRecord: null,
    totalCompletedMinutes: 0,
    displayDurationMinutes: null,
    sessionCount: 0,
  };
}

export function todayLunchStatusLabel(status: TodayLunchStatus): string {
  switch (status) {
    case "IN_PROGRESS":
      return "Currently on Lunch";
    case "COMPLETED":
      return "Completed";
    default:
      return "Not Started";
  }
}

export function lunchRecordStatusLabel(status: LunchRecordStatus): string {
  return status === "IN_PROGRESS" ? "Currently on Lunch" : "Completed";
}

export function parseLunchLocation(raw: unknown): LunchLocation | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const status = obj.status === "CAPTURED" ? "CAPTURED" : "UNAVAILABLE";
  const latitude = typeof obj.latitude === "number" && Number.isFinite(obj.latitude) ? obj.latitude : undefined;
  const longitude = typeof obj.longitude === "number" && Number.isFinite(obj.longitude) ? obj.longitude : undefined;
  const accuracy = typeof obj.accuracy === "number" && Number.isFinite(obj.accuracy) ? obj.accuracy : undefined;
  const note = typeof obj.note === "string" ? obj.note : undefined;
  if (status === "CAPTURED" && (latitude == null || longitude == null)) {
    return { status: "UNAVAILABLE", note: note || "Coordinates missing" };
  }
  return { status, latitude, longitude, accuracy, note };
}

export function parseLunchAuditEntry(raw: unknown): LunchAuditEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const actionRaw = String(obj.action || "");
  const validActions: LunchAuditEntry["action"][] = [
    "STARTED",
    "ENDED",
    "ADMIN_CREATED",
    "ADMIN_EDITED",
    "ADMIN_DELETED",
  ];
  const action = validActions.includes(actionRaw as LunchAuditEntry["action"])
    ? (actionRaw as LunchAuditEntry["action"])
    : "ADMIN_EDITED";
  const byRoleRaw = String(obj.byRole || "ADMIN");
  const byRole: LunchAuditEntry["byRole"] =
    byRoleRaw === "SUPERVISOR" || byRoleRaw === "STAFF" ? byRoleRaw : "ADMIN";
  return {
    id: String(obj.id || ""),
    action,
    by: String(obj.by || "Unknown"),
    byRole,
    at: typeof obj.at === "number" ? obj.at : 0,
    summary: String(obj.summary || ""),
    changes: Array.isArray(obj.changes)
      ? obj.changes.filter((c): c is string => typeof c === "string")
      : undefined,
    note: typeof obj.note === "string" ? obj.note : undefined,
  };
}

export function parseLunchSettings(
  docId: string,
  data: Record<string, unknown>
): EmployeeLunchSettings {
  return {
    employeeId: (data.employeeId as string) || docId,
    scheduledStartTime: normalizeScheduleTime(data.scheduledStartTime as string) || "",
    scheduledEndTime: normalizeScheduleTime(data.scheduledEndTime as string) || "",
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
    updatedBy: (data.updatedBy as string) || "",
  };
}

export function parseLunchRecord(docId: string, data: Record<string, unknown>): LunchRecord {
  const actualStartTime = typeof data.actualStartTime === "number" ? data.actualStartTime : 0;
  const actualEndTime =
    typeof data.actualEndTime === "number" && data.actualEndTime > 0 ? data.actualEndTime : null;
  const status: LunchRecordStatus =
    data.status === "IN_PROGRESS" && actualEndTime == null ? "IN_PROGRESS" : "COMPLETED";
  const computedDuration = computeDurationMinutes(actualStartTime, actualEndTime);
  const totalDuration =
    typeof data.totalDuration === "number" && Number.isFinite(data.totalDuration)
      ? data.totalDuration
      : computedDuration;

  const auditHistory = Array.isArray(data.auditHistory)
    ? data.auditHistory
        .map(parseLunchAuditEntry)
        .filter((e): e is LunchAuditEntry => e != null)
        .sort((a, b) => b.at - a.at)
    : [];

  return {
    id: (data.id as string) || docId,
    employeeId: (data.employeeId as string) || "",
    lunchDate: (data.lunchDate as string) || todayStr(),
    scheduledStartSnapshot: normalizeScheduleTime(data.scheduledStartSnapshot as string) || "",
    scheduledEndSnapshot: normalizeScheduleTime(data.scheduledEndSnapshot as string) || "",
    actualStartTime,
    actualEndTime,
    startLocation: parseLunchLocation(data.startLocation),
    endLocation: parseLunchLocation(data.endLocation),
    totalDuration,
    status,
    createdAt: typeof data.createdAt === "number" ? data.createdAt : actualStartTime,
    updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : actualStartTime,
    modifiedBy: (data.modifiedBy as string) || "",
    auditHistory,
  };
}

export function parseLunchAuditLog(docId: string, data: Record<string, unknown>): LunchAuditLog {
  const entry = parseLunchAuditEntry(data);
  return {
    id: docId,
    recordId: String(data.recordId || ""),
    employeeId: String(data.employeeId || ""),
    lunchDate: String(data.lunchDate || ""),
    action: entry?.action || "ADMIN_EDITED",
    by: entry?.by || "Admin",
    byRole: entry?.byRole || "ADMIN",
    at: entry?.at || 0,
    summary: entry?.summary || "",
    changes: entry?.changes,
    note: entry?.note,
  };
}

/** Group lunch records by date in reverse chronological order (newest date first). */
export function groupLunchRecordsByDate(
  records: LunchRecord[]
): Array<{ date: string; day: string; displayDate: string; records: LunchRecord[] }> {
  const map = new Map<string, LunchRecord[]>();
  for (const r of records) {
    const list = map.get(r.lunchDate) || [];
    list.push(r);
    map.set(r.lunchDate, list);
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, list]) => ({
      date,
      day: formatLunchDay(date),
      displayDate: formatLunchDateLong(date),
      records: [...list].sort((a, b) => b.actualStartTime - a.actualStartTime),
    }));
}

/**
 * Capture browser geolocation non-blockingly for lunch events.
 * If permission is denied or unavailable, returns `{ status: "UNAVAILABLE", note }`
 * so the timestamp can still be saved accurately.
 */
export function captureBrowserLunchLocation(): Promise<LunchLocation> {
  return new Promise((resolve) => {
    if (typeof window === "undefined" || !navigator.geolocation) {
      resolve({ status: "UNAVAILABLE", note: "Geolocation not supported by browser" });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          status: "CAPTURED",
          latitude: Number(pos.coords.latitude.toFixed(6)),
          longitude: Number(pos.coords.longitude.toFixed(6)),
          accuracy: Math.round(pos.coords.accuracy * 10) / 10,
        });
      },
      (err) => {
        const note =
          err.code === 1
            ? "Location permission denied"
            : err.code === 3
              ? "Location request timed out"
              : "Location unavailable";
        resolve({ status: "UNAVAILABLE", note });
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
    );
  });
}

export function formatLocationSummary(loc?: LunchLocation | null): string {
  if (!loc) return "Location unavailable";
  if (loc.status !== "CAPTURED" || loc.latitude == null || loc.longitude == null) {
    return loc.note ? `Location unavailable (${loc.note})` : "Location unavailable";
  }
  const acc = typeof loc.accuracy === "number" ? ` (±${Math.round(loc.accuracy)}m)` : "";
  return `${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}${acc}`;
}

export function isLunchLocationEqual(
  a?: LunchLocation | null,
  b?: LunchLocation | null
): boolean {
  const norm = (x?: LunchLocation | null) =>
    !x || x.status !== "CAPTURED"
      ? "UNAVAILABLE"
      : `${x.latitude?.toFixed(6) ?? ""},${x.longitude?.toFixed(6) ?? ""},${x.accuracy ?? ""}`;
  return norm(a) === norm(b);
}
