"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { collection, doc, onSnapshot, query, where } from "firebase/firestore";
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Clock,
  History,
  Info,
  Pencil,
  Plus,
  Save,
  Trash2,
} from "lucide-react";
import { getDb } from "@/lib/firebase";
import { useAuth } from "@/lib/auth-context";
import type {
  Employee,
  EmployeeLunchSettings,
  LunchAuditLog,
  LunchRecord,
  Role,
} from "@/lib/types";
import { todayStr } from "@/lib/csv";
import {
  computeDurationMinutes,
  computeTimeDifference,
  formatLunchDuration,
  formatLunchTimestamp,
  formatScheduleRange,
  getDayLunchSummary,
  groupLunchRecordsByDate,
  isValidScheduleRange,
  lunchRecordStatusLabel,
  parseLunchAuditLog,
  parseLunchRecord,
  parseLunchSettings,
} from "@/lib/lunch-utils";
import {
  LUNCH_AUDIT_LOGS_COLLECTION,
  LUNCH_RECORDS_COLLECTION,
  LUNCH_SETTINGS_COLLECTION,
  adminAddLunchRecord,
  adminDeleteLunchRecord,
  adminUpdateLunchRecord,
  saveEmployeeLunchSchedule,
} from "@/lib/lunch-service";
import {
  LiveElapsedBadge,
  LunchAvatar,
  LunchDiffPill,
  LunchLocationLink,
  LunchRoleBadge,
  LunchStatusBadge,
  useNowTick,
} from "@/components/lunch/LunchShared";
import LunchRecordModal, { type LunchRecordFormValues } from "@/components/lunch/LunchRecordModal";

function formatAuditTime(epochMs: number): string {
  if (!epochMs) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(epochMs));
}

function auditActionLabel(action: LunchAuditLog["action"]): string {
  switch (action) {
    case "STARTED":
      return "Started";
    case "ENDED":
      return "Ended";
    case "ADMIN_CREATED":
      return "Added by Admin";
    case "ADMIN_EDITED":
      return "Edited by Admin";
    case "ADMIN_DELETED":
      return "Deleted by Admin";
    default:
      return action;
  }
}

export default function EmployeeLunchDetailPage() {
  const params = useParams<{ employeeId: string }>();
  const employeeId = decodeURIComponent(params?.employeeId || "");
  const { session, isAdmin } = useAuth();

  const [employee, setEmployee] = useState<Employee | null>(null);
  const [customId, setCustomId] = useState("");
  const [schedule, setSchedule] = useState<EmployeeLunchSettings | null>(null);
  const [records, setRecords] = useState<LunchRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<LunchAuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  // Schedule form
  const [startInput, setStartInput] = useState("14:00");
  const [endInput, setEndInput] = useState("15:00");
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleMsg, setScheduleMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // History management modals & UI state
  const [modalMode, setModalMode] = useState<"closed" | "add" | "edit">("closed");
  const [editingRecord, setEditingRecord] = useState<LunchRecord | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LunchRecord | null>(null);
  const [deleteNote, setDeleteNote] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [historyMsg, setHistoryMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [expandedAuditIds, setExpandedAuditIds] = useState<Set<string>>(new Set());
  const [showGlobalAudit, setShowGlobalAudit] = useState(false);

  const today = todayStr();

  useEffect(() => {
    if (!employeeId) return;
    setLoading(true);
    setNotFound(false);

    const unsubEmp = onSnapshot(doc(getDb(), "employees", employeeId), (snap) => {
      if (!snap.exists()) {
        setEmployee(null);
        setNotFound(true);
        setLoading(false);
        return;
      }
      const data = snap.data();
      const role: Role = (data.role as string) === "SUPERVISOR" ? "SUPERVISOR" : "STAFF";
      setEmployee({
        id: (data.id as string) || snap.id,
        name: (data.name as string) || employeeId,
        phone: (data.phone as string) || snap.id,
        joiningDate: (data.joiningDate as string) || "",
        monthlySalary: (data.monthlySalary as number) || 0,
        profilePhotoUrl: (data.profilePhotoUrl as string) || undefined,
        attendancePercentage: (data.attendancePercentage as number) || 0,
        role,
      });
      setNotFound(false);
      setLoading(false);
    });

    const unsubProfile = onSnapshot(doc(getDb(), "employee_profiles", employeeId), (snap) => {
      setCustomId(snap.exists() ? String(snap.data().employeeId || "").trim() : "");
    });

    const unsubSettings = onSnapshot(doc(getDb(), LUNCH_SETTINGS_COLLECTION, employeeId), (snap) => {
      if (snap.exists()) {
        const parsed = parseLunchSettings(snap.id, snap.data() as Record<string, unknown>);
        setSchedule(parsed);
        if (!scheduleDirty) {
          setStartInput(parsed.scheduledStartTime || "14:00");
          setEndInput(parsed.scheduledEndTime || "15:00");
        }
      } else {
        setSchedule(null);
      }
    });

    const unsubRecords = onSnapshot(
      query(collection(getDb(), LUNCH_RECORDS_COLLECTION), where("employeeId", "==", employeeId)),
      (snap) => {
        const list = snap.docs
          .map((d) => parseLunchRecord(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => {
            if (b.lunchDate !== a.lunchDate) return b.lunchDate.localeCompare(a.lunchDate);
            return b.actualStartTime - a.actualStartTime;
          });
        setRecords(list);
      }
    );

    const unsubAudit = onSnapshot(
      query(
        collection(getDb(), LUNCH_AUDIT_LOGS_COLLECTION),
        where("employeeId", "==", employeeId)
      ),
      (snap) => {
        const logs = snap.docs
          .map((d) => parseLunchAuditLog(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => b.at - a.at);
        setAuditLogs(logs);
      },
      (err) => {
        console.error(err);
      }
    );

    return () => {
      unsubEmp();
      unsubProfile();
      unsubSettings();
      unsubRecords();
      unsubAudit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeId]);

  // Sync schedule form inputs when Firestore updates and user isn't mid-edit
  useEffect(() => {
    if (!scheduleDirty && schedule) {
      setStartInput(schedule.scheduledStartTime || "14:00");
      setEndInput(schedule.scheduledEndTime || "15:00");
    }
  }, [schedule, scheduleDirty]);

  const hasActive = records.some((r) => r.status === "IN_PROGRESS" && !r.actualEndTime);
  const nowMs = useNowTick(hasActive, 1000);

  const todaySummary = useMemo(
    () => getDayLunchSummary(records, today, nowMs),
    [records, today, nowMs]
  );

  const grouped = useMemo(() => groupLunchRecordsByDate(records), [records]);

  const displayId = customId || employee?.id || employeeId;

  async function handleSaveSchedule(e: React.FormEvent) {
    e.preventDefault();
    if (!employee) return;
    setScheduleMsg(null);
    if (!isValidScheduleRange(startInput, endInput)) {
      setScheduleMsg({ kind: "err", text: "Lunch end time must be after lunch start time." });
      return;
    }
    setSavingSchedule(true);
    try {
      await saveEmployeeLunchSchedule(
        employee.phone,
        startInput,
        endInput,
        session?.name || "Admin"
      );
      setScheduleDirty(false);
      setScheduleMsg({
        kind: "ok",
        text: `Schedule saved (${formatScheduleRange(startInput, endInput)}). Previous records remain unchanged.`,
      });
    } catch (err) {
      setScheduleMsg({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to save schedule.",
      });
    } finally {
      setSavingSchedule(false);
    }
  }

  async function handleModalSubmit(values: LunchRecordFormValues) {
    if (!employee) return;
    setHistoryMsg(null);
    const adminName = session?.name || "Admin";
    if (modalMode === "edit" && editingRecord) {
      await adminUpdateLunchRecord({
        existing: editingRecord,
        ...values,
        adminName,
      });
      setHistoryMsg({ kind: "ok", text: "Lunch record updated and logged in audit history." });
    } else {
      await adminAddLunchRecord({
        employeeId: employee.phone,
        ...values,
        adminName,
      });
      setHistoryMsg({ kind: "ok", text: "Lunch record added successfully." });
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    setHistoryMsg(null);
    try {
      await adminDeleteLunchRecord({
        record: deleteTarget,
        adminName: session?.name || "Admin",
        note: deleteNote.trim(),
      });
      setHistoryMsg({ kind: "ok", text: "Lunch record deleted (audit log preserved)." });
      setDeleteTarget(null);
      setDeleteNote("");
    } catch (err) {
      setHistoryMsg({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to delete record.",
      });
    } finally {
      setDeleting(false);
    }
  }

  function toggleRecordAudit(id: string) {
    setExpandedAuditIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (!isAdmin) {
    return (
      <div className="surface p-6 text-center text-sm text-[var(--text-muted)]">
        Admin access required.
      </div>
    );
  }

  if (loading) {
    return (
      <div className="space-y-5">
        <div className="surface h-44 animate-pulse bg-white/70" />
        <div className="surface h-64 animate-pulse bg-white/70" />
      </div>
    );
  }

  if (notFound || !employee) {
    return (
      <div className="surface space-y-4 p-8 text-center">
        <p className="font-display text-lg font-bold text-ink">Employee not found</p>
        <Link href="/dashboard/lunch" className="btn btn-secondary">
          <ArrowLeft size={16} />
          Back to Lunch
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Back navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href="/dashboard/lunch" className="btn btn-secondary btn-sm">
          <ArrowLeft size={14} />
          Back to All Employees
        </Link>
        <span className="text-xs text-[var(--text-muted)]">
          Independent monitoring · Does not affect attendance or salary
        </span>
      </div>

      {/* Section A: Lunch Schedule Settings (Top) */}
      <section className="surface overflow-hidden">
        <div className="border-b border-[var(--border)] bg-gradient-to-r from-ink/[0.03] via-transparent to-jade-soft/30 p-5 sm:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              <LunchAvatar name={employee.name} photoUrl={employee.profilePhotoUrl} size="lg" />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-xl font-bold text-ink sm:text-2xl">
                    {employee.name}
                  </h2>
                  <LunchRoleBadge role={employee.role} />
                </div>
                <p className="mt-0.5 text-sm text-[var(--text-muted)]">
                  ID: <span className="font-semibold text-[var(--text)]">{displayId}</span>
                  {displayId !== employee.phone ? ` · ${employee.phone}` : ""}
                </p>
              </div>
            </div>

            <div className="flex flex-col items-start gap-1.5 sm:items-end">
              <LunchStatusBadge status={todaySummary.status} />
              {todaySummary.status === "IN_PROGRESS" && todaySummary.activeRecord ? (
                <LiveElapsedBadge
                  startEpochMs={todaySummary.activeRecord.actualStartTime}
                  nowEpochMs={nowMs}
                />
              ) : todaySummary.status === "COMPLETED" &&
                todaySummary.displayDurationMinutes != null ? (
                <span className="text-xs font-semibold text-jade-deep">
                  Today: {formatLunchDuration(todaySummary.displayDurationMinutes)}
                </span>
              ) : (
                <span className="text-xs text-[var(--text-faint)]">No lunch taken today</span>
              )}
            </div>
          </div>
        </div>

        <form onSubmit={handleSaveSchedule} className="p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="font-display text-base font-bold text-ink">
                Assigned Lunch Schedule
              </h3>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                Currently assigned:{" "}
                <span className="font-semibold text-[var(--text)]">
                  {schedule
                    ? formatScheduleRange(schedule.scheduledStartTime, schedule.scheduledEndTime)
                    : "Not assigned yet"}
                </span>
                {schedule?.updatedAt ? (
                  <span className="text-[var(--text-faint)]">
                    {" "}
                    · Updated {formatAuditTime(schedule.updatedAt)}
                    {schedule.updatedBy ? ` by ${schedule.updatedBy}` : ""}
                  </span>
                ) : null}
              </p>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <div>
              <label className="label">Lunch Start Time</label>
              <input
                type="time"
                className="input"
                value={startInput}
                onChange={(e) => {
                  setStartInput(e.target.value);
                  setScheduleDirty(true);
                  setScheduleMsg(null);
                }}
                required
              />
            </div>
            <div>
              <label className="label">Lunch End Time</label>
              <input
                type="time"
                className="input"
                value={endInput}
                onChange={(e) => {
                  setEndInput(e.target.value);
                  setScheduleDirty(true);
                  setScheduleMsg(null);
                }}
                required
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary h-[46px]"
              disabled={savingSchedule}
            >
              <Save size={16} />
              {savingSchedule ? "Saving…" : "Save Schedule"}
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-xs text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-1.5">
              <Info size={13} className="shrink-0 text-jade-deep" />
              Schedule changes apply prospectively and do not rewrite previous lunch records.
            </span>
            {isValidScheduleRange(startInput, endInput) && (
              <span className="font-semibold text-[var(--text)]">
                Preview: {formatScheduleRange(startInput, endInput)}
              </span>
            )}
          </div>

          {scheduleMsg && (
            <p
              className={`mt-3 rounded-xl px-3.5 py-2 text-xs font-medium ${
                scheduleMsg.kind === "ok"
                  ? "bg-jade-soft/70 text-jade-deep"
                  : "border border-danger/25 bg-danger/5 text-danger"
              }`}
            >
              {scheduleMsg.text}
            </p>
          )}
        </form>
      </section>

      {/* Section B: Lunch History (Below Schedule) */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-lg font-bold text-ink">Lunch History</h3>
            <p className="text-xs text-[var(--text-muted)]">
              {records.length} record{records.length === 1 ? "" : "s"} grouped by date (newest first)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setShowGlobalAudit((v) => !v)}
            >
              <History size={14} />
              Audit Log ({auditLogs.length})
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setEditingRecord(null);
                setModalMode("add");
              }}
            >
              <Plus size={15} />
              Add Record
            </button>
          </div>
        </div>

        {historyMsg && (
          <p
            className={`rounded-xl px-3.5 py-2 text-xs font-medium ${
              historyMsg.kind === "ok"
                ? "bg-jade-soft/70 text-jade-deep"
                : "border border-danger/25 bg-danger/5 text-danger"
            }`}
          >
            {historyMsg.text}
          </p>
        )}

        {/* Collapsible permanent Admin Audit Log (includes deletions) */}
        {showGlobalAudit && (
          <div className="surface p-4 sm:p-5">
            <div className="mb-3 flex items-center justify-between">
              <h4 className="font-display text-sm font-bold text-ink">
                Admin Modification Audit Log
              </h4>
              <button
                type="button"
                className="text-xs font-semibold text-[var(--text-muted)] hover:text-ink"
                onClick={() => setShowGlobalAudit(false)}
              >
                Close
              </button>
            </div>
            {auditLogs.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">
                No admin additions, edits, or deletions recorded yet.
              </p>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {auditLogs.map((log) => (
                  <div key={log.id} className="py-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`badge !text-[10px] ${
                            log.action === "ADMIN_DELETED"
                              ? "badge-danger"
                              : log.action === "ADMIN_CREATED"
                                ? "badge-success"
                                : "badge-warn"
                          }`}
                        >
                          {auditActionLabel(log.action)}
                        </span>
                        <span className="font-semibold text-[var(--text)]">{log.summary}</span>
                        <span className="text-[var(--text-faint)]">({log.lunchDate})</span>
                      </div>
                      <span className="text-[var(--text-faint)]">
                        {log.by} · {formatAuditTime(log.at)}
                      </span>
                    </div>
                    {log.changes && log.changes.length > 0 && (
                      <ul className="mt-1 list-inside list-disc space-y-0.5 pl-1 text-[11px] text-[var(--text-muted)]">
                        {log.changes.map((c, i) => (
                          <li key={i}>{c}</li>
                        ))}
                      </ul>
                    )}
                    {log.note && (
                      <p className="mt-1 italic text-[11px] text-[var(--text-muted)]">
                        Note: {log.note}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {grouped.length === 0 ? (
          <div className="surface flex flex-col items-center gap-2 px-6 py-14 text-center">
            <Clock size={22} className="text-[var(--text-faint)]" />
            <p className="font-semibold text-[var(--text)]">No lunch records yet</p>
            <p className="text-xs text-[var(--text-muted)]">
              Records appear here when the employee tracks lunch, or you can add one manually.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {grouped.map((group) => (
              <div key={group.date} className="surface overflow-hidden">
                {/* Date Group Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-mist)]/60 px-4 py-3 sm:px-5">
                  <div className="flex items-center gap-2.5">
                    <span className="rounded-lg bg-ink px-2.5 py-1 text-xs font-bold text-jade">
                      {group.day}
                    </span>
                    <h4 className="font-display text-sm font-bold text-ink sm:text-base">
                      {group.displayDate}
                    </h4>
                  </div>
                  <span className="text-xs font-medium text-[var(--text-muted)]">
                    {group.records.length} session{group.records.length === 1 ? "" : "s"}
                  </span>
                </div>

                {/* Records inside this date */}
                <div className="divide-y divide-[var(--border)]">
                  {group.records.map((rec) => {
                    const isActive = rec.status === "IN_PROGRESS" && !rec.actualEndTime;
                    const logoutDiff = computeTimeDifference(
                      rec.actualStartTime,
                      rec.lunchDate,
                      rec.scheduledStartSnapshot
                    );
                    const loginDiff = isActive
                      ? null
                      : computeTimeDifference(
                          rec.actualEndTime,
                          rec.lunchDate,
                          rec.scheduledEndSnapshot
                        );
                    const durationMinutes = isActive
                      ? null
                      : (rec.totalDuration ??
                        computeDurationMinutes(rec.actualStartTime, rec.actualEndTime));
                    const auditExpanded = expandedAuditIds.has(rec.id);

                    return (
                      <div key={rec.id} className="p-4 sm:p-5 space-y-4">
                        {/* Record top row: schedule snapshot, status, actions */}
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <LunchStatusBadge status={isActive ? "IN_PROGRESS" : "COMPLETED"} />
                            <span className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-xs text-[var(--text-muted)]">
                              Scheduled:{" "}
                              <strong className="text-[var(--text)]">
                                {formatScheduleRange(
                                  rec.scheduledStartSnapshot,
                                  rec.scheduledEndSnapshot
                                )}
                              </strong>
                            </span>
                            {isActive ? (
                              <LiveElapsedBadge
                                startEpochMs={rec.actualStartTime}
                                nowEpochMs={nowMs}
                              />
                            ) : (
                              <span className="rounded-full bg-jade-soft/70 px-3 py-1 text-xs font-bold text-jade-deep">
                                Duration: {formatLunchDuration(durationMinutes)}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm !px-2.5"
                              onClick={() => {
                                setEditingRecord(rec);
                                setModalMode("edit");
                              }}
                              title="Edit record"
                            >
                              <Pencil size={13} />
                              <span className="hidden sm:inline">Edit</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm !px-2.5"
                              onClick={() => {
                                setDeleteTarget(rec);
                                setDeleteNote("");
                              }}
                              title="Delete record"
                            >
                              <Trash2 size={13} />
                              <span className="hidden sm:inline">Delete</span>
                            </button>
                          </div>
                        </div>

                        {/* Complete structured details grid */}
                        <div className="overflow-x-auto">
                          <table className="w-full min-w-[680px] text-left text-xs">
                            <thead>
                              <tr className="border-b border-[var(--border)] text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                                <th className="py-2 pr-3">Event</th>
                                <th className="py-2 pr-3">Actual Time</th>
                                <th className="py-2 pr-3">Difference vs Schedule</th>
                                <th className="py-2 pr-3">Location</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--border)]/60">
                              <tr>
                                <td className="py-2.5 pr-3 font-semibold text-[var(--text)]">
                                  Actual Logout (Start Lunch)
                                </td>
                                <td className="py-2.5 pr-3 font-display text-sm font-bold text-ink">
                                  {formatLunchTimestamp(rec.actualStartTime)}
                                </td>
                                <td className="py-2.5 pr-3">
                                  <LunchDiffPill diff={logoutDiff} />
                                </td>
                                <td className="py-2.5 pr-3">
                                  <LunchLocationLink location={rec.startLocation} />
                                </td>
                              </tr>
                              <tr>
                                <td className="py-2.5 pr-3 font-semibold text-[var(--text)]">
                                  Actual Login (End Lunch)
                                </td>
                                <td className="py-2.5 pr-3 font-display text-sm font-bold text-ink">
                                  {isActive ? (
                                    <span className="text-xs font-medium italic text-[var(--text-faint)]">
                                      Pending return…
                                    </span>
                                  ) : (
                                    formatLunchTimestamp(rec.actualEndTime)
                                  )}
                                </td>
                                <td className="py-2.5 pr-3">
                                  {isActive ? (
                                    <span className="text-xs italic text-[var(--text-faint)]">
                                      Pending
                                    </span>
                                  ) : (
                                    <LunchDiffPill diff={loginDiff} />
                                  )}
                                </td>
                                <td className="py-2.5 pr-3">
                                  <LunchLocationLink
                                    location={rec.endLocation}
                                    pending={isActive}
                                  />
                                </td>
                              </tr>
                            </tbody>
                          </table>
                        </div>

                        {/* Metadata + per-record audit trail */}
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-[var(--text-faint)]">
                          <span>
                            Status: <strong className="text-[var(--text-muted)]">{lunchRecordStatusLabel(rec.status)}</strong>
                            {rec.modifiedBy ? ` · Last updated by ${rec.modifiedBy}` : ""}
                          </span>
                          {rec.auditHistory && rec.auditHistory.length > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleRecordAudit(rec.id)}
                              className="inline-flex items-center gap-1 font-semibold text-jade-deep hover:underline"
                            >
                              <History size={12} />
                              Audit history ({rec.auditHistory.length})
                              {auditExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                            </button>
                          )}
                        </div>

                        {auditExpanded && rec.auditHistory && rec.auditHistory.length > 0 && (
                          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2">
                            {rec.auditHistory.map((entry) => (
                              <div key={entry.id} className="text-[11px]">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-semibold text-[var(--text)]">
                                    {auditActionLabel(entry.action)} — {entry.summary}
                                  </span>
                                  <span className="text-[var(--text-faint)]">
                                    {entry.by} ({entry.byRole}) · {formatAuditTime(entry.at)}
                                  </span>
                                </div>
                                {entry.changes && entry.changes.length > 0 && (
                                  <ul className="mt-0.5 list-inside list-disc pl-1 text-[var(--text-muted)]">
                                    {entry.changes.map((c, idx) => (
                                      <li key={idx}>{c}</li>
                                    ))}
                                  </ul>
                                )}
                                {entry.note && (
                                  <p className="mt-0.5 italic text-[var(--text-muted)]">
                                    Note: {entry.note}
                                  </p>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Add / Edit Record Modal */}
      <LunchRecordModal
        open={modalMode !== "closed"}
        mode={modalMode === "edit" ? "edit" : "add"}
        existing={editingRecord}
        defaultSchedule={schedule}
        onClose={() => {
          setModalMode("closed");
          setEditingRecord(null);
        }}
        onSubmit={handleModalSubmit}
      />

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl space-y-4">
            <div>
              <h3 className="font-display text-lg font-bold text-ink">Delete Lunch Record?</h3>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                This removes the record from {deleteTarget.lunchDate} (
                {formatLunchTimestamp(deleteTarget.actualStartTime)} –{" "}
                {deleteTarget.actualEndTime
                  ? formatLunchTimestamp(deleteTarget.actualEndTime)
                  : "Pending"}
                ). A deletion entry will be preserved in the Admin Audit Log.
              </p>
            </div>
            <div>
              <label className="label">Reason (optional)</label>
              <input
                type="text"
                className="input !py-2 !text-sm"
                placeholder="e.g. Duplicate entry"
                value={deleteNote}
                onChange={(e) => setDeleteNote(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleConfirmDelete()}
                disabled={deleting}
              >
                {deleting ? "Deleting…" : "Delete Record"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
