"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { collection, onSnapshot, query, where } from "firebase/firestore";
import {
  Bell,
  BellOff,
  CheckCircle2,
  ChevronRight,
  Clock,
  Search,
  Timer,
  Users,
  UtensilsCrossed,
} from "lucide-react";
import { getDb } from "@/lib/firebase";
import { useAuth } from "@/lib/auth-context";
import type { Employee, EmployeeLunchSettings, LunchRecord, Role } from "@/lib/types";
import { todayStr } from "@/lib/csv";
import {
  formatLunchDuration,
  formatLunchTimestamp,
  formatScheduleRange,
  getDayLunchSummary,
  parseLunchRecord,
  parseLunchSettings,
} from "@/lib/lunch-utils";
import {
  LUNCH_RECORDS_COLLECTION,
  LUNCH_SETTINGS_COLLECTION,
  setEmployeeLunchAlarm,
} from "@/lib/lunch-service";
import {
  LiveElapsedBadge,
  LunchAvatar,
  LunchRoleBadge,
  LunchStatusBadge,
  useNowTick,
} from "@/components/lunch/LunchShared";

type FilterKey = "ALL" | "STAFF" | "SUPERVISOR" | "ON_LUNCH";

export default function AdminLunchPage() {
  const { session, isAdmin } = useAuth();
  const [togglingAlarmId, setTogglingAlarmId] = useState<string | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [settingsMap, setSettingsMap] = useState<Map<string, EmployeeLunchSettings>>(new Map());
  const [todayRecords, setTodayRecords] = useState<LunchRecord[]>([]);
  const [activeRecords, setActiveRecords] = useState<LunchRecord[]>([]);
  const [profileIds, setProfileIds] = useState<Map<string, string>>(new Map());
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterKey>("ALL");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const today = todayStr();

  useEffect(() => {
    const unsubEmp = onSnapshot(
      collection(getDb(), "employees"),
      (snap) => {
        const list: Employee[] = snap.docs
          .filter((d) => {
            const role = d.data().role as string | undefined;
            return role === "STAFF" || role === "SUPERVISOR" || !role;
          })
          .map((d) => {
            const data = d.data();
            const rawRole = (data.role as string) || "STAFF";
            const role: Role = rawRole === "SUPERVISOR" ? "SUPERVISOR" : "STAFF";
            return {
              id: (data.id as string) || d.id,
              name: (data.name as string) || (data.phone as string) || d.id,
              phone: (data.phone as string) || d.id,
              joiningDate: (data.joiningDate as string) || "",
              monthlySalary: (data.monthlySalary as number) || 0,
              profilePhotoUrl: (data.profilePhotoUrl as string) || undefined,
              attendancePercentage: (data.attendancePercentage as number) || 0,
              role,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        setEmployees(list);
        setLoading(false);
      },
      () => {
        setLoadError("Could not load employees. Please check your connection.");
        setLoading(false);
      }
    );

    const unsubProfiles = onSnapshot(collection(getDb(), "employee_profiles"), (snap) => {
      const map = new Map<string, string>();
      snap.docs.forEach((d) => {
        const customId = String(d.data().employeeId || "").trim();
        if (customId) map.set(d.id, customId);
      });
      setProfileIds(map);
    });

    const unsubSettings = onSnapshot(
      collection(getDb(), LUNCH_SETTINGS_COLLECTION),
      (snap) => {
        const map = new Map<string, EmployeeLunchSettings>();
        snap.docs.forEach((d) => {
          const parsed = parseLunchSettings(d.id, d.data() as Record<string, unknown>);
          map.set(parsed.employeeId, parsed);
        });
        setSettingsMap(map);
      },
      (err) => {
        console.error(err);
      }
    );

    const unsubToday = onSnapshot(
      query(collection(getDb(), LUNCH_RECORDS_COLLECTION), where("lunchDate", "==", today)),
      (snap) => {
        setTodayRecords(
          snap.docs.map((d) => parseLunchRecord(d.id, d.data() as Record<string, unknown>))
        );
      },
      (err) => {
        console.error(err);
        setLoadError("Could not load lunch records. Verify Firestore rules are deployed.");
      }
    );

    // Also subscribe to any open sessions across date boundaries so status stays accurate
    const unsubActive = onSnapshot(
      query(collection(getDb(), LUNCH_RECORDS_COLLECTION), where("status", "==", "IN_PROGRESS")),
      (snap) => {
        setActiveRecords(
          snap.docs.map((d) => parseLunchRecord(d.id, d.data() as Record<string, unknown>))
        );
      },
      (err) => {
        console.error(err);
      }
    );

    return () => {
      unsubEmp();
      unsubProfiles();
      unsubSettings();
      unsubToday();
      unsubActive();
    };
  }, [today]);

  const recordsByEmployee = useMemo(() => {
    const merged = new Map<string, LunchRecord>();
    for (const r of todayRecords) merged.set(r.id, r);
    for (const r of activeRecords) merged.set(r.id, r);

    const byEmp = new Map<string, LunchRecord[]>();
    merged.forEach((r) => {
      const list = byEmp.get(r.employeeId) || [];
      list.push(r);
      byEmp.set(r.employeeId, list);
    });
    return byEmp;
  }, [todayRecords, activeRecords]);

  const hasAnyActive = activeRecords.some((r) => r.status === "IN_PROGRESS" && !r.actualEndTime);
  const nowMs = useNowTick(hasAnyActive, 1000);

  const enriched = useMemo(() => {
    return employees.map((emp) => {
      const displayId = profileIds.get(emp.phone) || emp.id || emp.phone;
      const schedule = settingsMap.get(emp.phone) || null;
      const empRecords = recordsByEmployee.get(emp.phone) || [];
      const summary = getDayLunchSummary(empRecords, today, nowMs);
      return { emp, displayId, schedule, summary };
    });
  }, [employees, profileIds, settingsMap, recordsByEmployee, today, nowMs]);

  const stats = useMemo(() => {
    let onLunch = 0;
    let completed = 0;
    let notStarted = 0;
    for (const item of enriched) {
      if (item.summary.status === "IN_PROGRESS") onLunch++;
      else if (item.summary.status === "COMPLETED") completed++;
      else notStarted++;
    }
    return {
      total: enriched.length,
      onLunch,
      completed,
      notStarted,
    };
  }, [enriched]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched.filter(({ emp, displayId, summary }) => {
      if (filter === "STAFF" && emp.role !== "STAFF") return false;
      if (filter === "SUPERVISOR" && emp.role !== "SUPERVISOR") return false;
      if (filter === "ON_LUNCH" && summary.status !== "IN_PROGRESS") return false;
      if (!q) return true;
      return (
        emp.name.toLowerCase().includes(q) ||
        displayId.toLowerCase().includes(q) ||
        emp.phone.toLowerCase().includes(q)
      );
    });
  }, [enriched, search, filter]);

  const filterOptions: { key: FilterKey; label: string; count: number }[] = [
    { key: "ALL", label: "All", count: enriched.length },
    {
      key: "STAFF",
      label: "Staff",
      count: enriched.filter((x) => x.emp.role === "STAFF").length,
    },
    {
      key: "SUPERVISOR",
      label: "Supervisors",
      count: enriched.filter((x) => x.emp.role === "SUPERVISOR").length,
    },
    { key: "ON_LUNCH", label: "Currently on Lunch", count: stats.onLunch },
  ];

  const todayFormatted = useMemo(
    () =>
      new Date(`${today}T12:00:00+05:30`).toLocaleDateString("en-IN", {
        timeZone: "Asia/Kolkata",
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      }),
    [today]
  );

  async function handleToggleAlarm(
    e: React.MouseEvent,
    empPhone: string,
    currentlyActive: boolean
  ) {
    e.preventDefault();
    e.stopPropagation();
    setTogglingAlarmId(empPhone);
    try {
      await setEmployeeLunchAlarm(empPhone, !currentlyActive, session?.name || "Admin");
    } catch (err) {
      console.error(err);
    } finally {
      setTogglingAlarmId(null);
    }
  }

  if (!isAdmin) {
    return (
      <div className="surface p-6 text-center text-sm text-[var(--text-muted)]">
        Admin access required to manage employee lunch schedules and history.
      </div>
    );
  }

  return (
    <div className="space-y-5 lg:space-y-6">
      <div className="page-toolbar">
        <div>
          <h2 className="font-display text-xl font-bold tracking-tight text-ink">
            Lunch Management
          </h2>
          <p className="mt-0.5 text-sm text-[var(--text-muted)]">
            {todayFormatted}
          </p>
        </div>
      </div>

      {/* Stats strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Total Team" value={stats.total} icon={<Users size={16} />} accent="bronze" />
        <StatTile
          label="Currently on Lunch"
          value={stats.onLunch}
          icon={<Timer size={16} />}
          accent="warn"
        />
        <StatTile
          label="Completed Today"
          value={stats.completed}
          icon={<CheckCircle2 size={16} />}
          accent="jade"
        />
        <StatTile
          label="Not Started"
          value={stats.notStarted}
          icon={<Clock size={16} />}
          accent="neutral"
        />
      </div>

      {/* Search & Filter Controls */}
      <div className="surface p-4 space-y-3">
        <div className="relative">
          <Search
            size={16}
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-faint)]"
          />
          <input
            type="text"
            className="search-input !pl-10"
            placeholder="Search employee by name or ID…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="mobile-chip-scroll flex flex-wrap gap-2">
          {filterOptions.map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => setFilter(opt.key)}
              className={`filter-pill gap-1.5 ${filter === opt.key ? "active" : ""}`}
            >
              <span>{opt.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                  filter === opt.key ? "bg-white/20 text-white" : "bg-[var(--surface-mist)] text-[var(--text-muted)]"
                }`}
              >
                {opt.count}
              </span>
            </button>
          ))}
        </div>
      </div>

      {loadError && (
        <div className="rounded-xl border border-danger/25 bg-danger/5 px-4 py-3 text-sm text-danger">
          {loadError}
        </div>
      )}

      {/* Employee Cards */}
      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="surface h-44 animate-pulse bg-white/70 p-5" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="surface flex flex-col items-center gap-2 px-6 py-16 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--surface-mist)] text-[var(--text-muted)]">
            <UtensilsCrossed size={20} />
          </div>
          <p className="font-semibold text-[var(--text)]">No matching employees</p>
          <p className="text-xs text-[var(--text-muted)]">
            Try clearing your search or switching the filter.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map(({ emp, displayId, schedule, summary }) => (
            <Link
              key={emp.phone}
              href={`/dashboard/lunch/${encodeURIComponent(emp.phone)}`}
              className="surface surface-interactive group flex flex-col justify-between gap-4 p-4 sm:p-5"
            >
              {/* Header */}
              <div className="flex items-start gap-3.5">
                <LunchAvatar name={emp.name} photoUrl={emp.profilePhotoUrl} size="md" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <p className="truncate font-display text-base font-bold text-ink group-hover:text-jade-deep">
                      {emp.name}
                    </p>
                    <ChevronRight
                      size={16}
                      className="mt-0.5 shrink-0 text-[var(--text-faint)] transition group-hover:translate-x-0.5 group-hover:text-jade-deep"
                    />
                  </div>
                  <p className="truncate text-xs text-[var(--text-muted)]">
                    ID: <span className="font-medium text-[var(--text)]">{displayId}</span>
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <LunchRoleBadge role={emp.role} />
                    <LunchStatusBadge status={summary.status} />
                  </div>
                </div>
              </div>

              {/* Metrics */}
              <div className="grid grid-cols-2 gap-2.5 border-t border-[var(--border)] pt-3.5">
                <div className="rounded-xl bg-[var(--surface)] px-3 py-2">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                    Assigned Time
                  </p>
                  <p className="mt-0.5 truncate text-xs font-semibold text-[var(--text)]">
                    {schedule
                      ? formatScheduleRange(schedule.scheduledStartTime, schedule.scheduledEndTime)
                      : "Not assigned"}
                  </p>
                </div>
                <div className="rounded-xl bg-[var(--surface)] px-3 py-2">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                    Today&apos;s Duration
                  </p>
                    <div className="mt-0.5">
                      {summary.status === "IN_PROGRESS" && summary.activeRecord ? (
                        <LiveElapsedBadge
                          startEpochMs={summary.activeRecord.actualStartTime}
                          nowEpochMs={nowMs}
                        />
                      ) : summary.status === "COMPLETED" && summary.displayDurationMinutes != null ? (
                        <p className="truncate text-xs font-semibold text-jade-deep">
                          {formatLunchDuration(summary.displayDurationMinutes)}
                        </p>
                      ) : (
                        <p className="text-xs font-medium text-[var(--text-faint)]">—</p>
                      )}
                    </div>
                  </div>
                </div>

                {/* Alarm Toggle Button */}
                <button
                  type="button"
                  disabled={togglingAlarmId === emp.phone}
                  title="Sends: Admin calling — come to cabin"
                  onClick={(e) =>
                    void handleToggleAlarm(e, emp.phone, Boolean(schedule?.alarmActive))
                  }
                  className={`flex w-full items-center justify-center gap-2 rounded-xl px-3 py-2 text-xs font-bold transition ${
                    schedule?.alarmActive
                      ? "bg-danger text-white shadow-sm hover:bg-danger/90 animate-pulseSoft"
                      : "border border-[var(--border-strong)] bg-white text-[var(--text)] hover:border-danger/40 hover:bg-danger/5 hover:text-danger"
                  }`}
                >
                  {schedule?.alarmActive ? <BellOff size={14} /> : <Bell size={14} />}
                  {togglingAlarmId === emp.phone
                    ? "Updating…"
                    : schedule?.alarmActive
                      ? "Calling — Tap to Stop"
                      : "Call to Cabin"}
                </button>
                {!schedule?.alarmActive &&
                  schedule?.alarmAckStatus === "COMING" &&
                  schedule.alarmAckAt && (
                    <p className="text-center text-[11px] font-semibold text-jade-deep">
                      Coming! · {formatLunchTimestamp(schedule.alarmAckAt)}
                    </p>
                  )}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function StatTile({
  label,
  value,
  icon,
  accent,
}: {
  label: string;
  value: number;
  icon: React.ReactNode;
  accent: "jade" | "warn" | "bronze" | "neutral";
}) {
  const iconBg =
    accent === "warn"
      ? "bg-warning/15 text-[#9a6b10]"
      : accent === "jade"
        ? "bg-jade-soft text-jade-deep"
        : accent === "bronze"
          ? "bg-bronze-soft text-[#8a6a35]"
          : "bg-[var(--surface-mist)] text-[var(--text-muted)]";

  return (
    <div className="stat-card !p-3.5 sm:!p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="stat-card-label !text-[10px]">{label}</p>
          <p className="stat-card-value !text-xl sm:!text-2xl">{value}</p>
        </div>
        <div className={`flex h-8 w-8 items-center justify-center rounded-lg ${iconBg}`}>{icon}</div>
      </div>
    </div>
  );
}
