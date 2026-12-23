"use client";

import { useEffect, useMemo, useState } from "react";
import { collection, doc, onSnapshot, query, where } from "firebase/firestore";
import { Bell, CheckCircle2, Clock, MapPinOff, Play, Square, UtensilsCrossed } from "lucide-react";
import { getDb } from "@/lib/firebase";
import { useAuth, isSupervisorSession } from "@/lib/auth-context";
import type { EmployeeLunchSettings, LunchRecord } from "@/lib/types";
import { todayStr } from "@/lib/csv";
import {
  captureBrowserLunchLocation,
  computeDurationMinutes,
  computeTimeDifference,
  formatLunchDuration,
  formatLunchTimestamp,
  formatScheduleRange,
  getDayLunchSummary,
  groupLunchRecordsByDate,
  parseLunchRecord,
  parseLunchSettings,
} from "@/lib/lunch-utils";
import {
  LUNCH_RECORDS_COLLECTION,
  LUNCH_SETTINGS_COLLECTION,
  endLunchSession,
  startLunchSession,
} from "@/lib/lunch-service";
import {
  LiveElapsedBadge,
  LunchDiffPill,
  LunchLocationLink,
  LunchStatusBadge,
  useNowTick,
} from "@/components/lunch/LunchShared";
import PageToolbar from "@/components/admin/PageToolbar";

export default function MyLunchPage() {
  const { session } = useAuth();
  const [schedule, setSchedule] = useState<EmployeeLunchSettings | null>(null);
  const [records, setRecords] = useState<LunchRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(
    null
  );

  const phone = session?.phone ?? "";
  const today = todayStr();

  useEffect(() => {
    if (!phone) return;
    const unsubSettings = onSnapshot(doc(getDb(), LUNCH_SETTINGS_COLLECTION, phone), (snap) => {
      if (snap.exists()) {
        setSchedule(parseLunchSettings(snap.id, snap.data() as Record<string, unknown>));
      } else {
        setSchedule(null);
      }
    });

    const unsubRecords = onSnapshot(
      query(collection(getDb(), LUNCH_RECORDS_COLLECTION), where("employeeId", "==", phone)),
      (snap) => {
        const list = snap.docs
          .map((d) => parseLunchRecord(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => {
            if (b.lunchDate !== a.lunchDate) return b.lunchDate.localeCompare(a.lunchDate);
            return b.actualStartTime - a.actualStartTime;
          });
        setRecords(list);
        setLoading(false);
      },
      (err) => {
        console.error(err);
        setLoading(false);
      }
    );

    return () => {
      unsubSettings();
      unsubRecords();
    };
  }, [phone]);

  const hasActive = records.some((r) => r.status === "IN_PROGRESS" && !r.actualEndTime);
  const nowMs = useNowTick(hasActive, 1000);

  const todaySummary = useMemo(
    () => getDayLunchSummary(records, today, nowMs),
    [records, today, nowMs]
  );

  const grouped = useMemo(() => groupLunchRecordsByDate(records), [records]);

  async function handleStartLunch() {
    if (!session || !isSupervisorSession(session)) return;
    setActing(true);
    setFeedback(null);
    try {
      const location = await captureBrowserLunchLocation();
      await startLunchSession({
        employeeId: session.phone,
        schedule,
        location,
        actorName: session.name,
        actorRole: "SUPERVISOR",
      });
      if (location.status === "UNAVAILABLE") {
        setFeedback({
          kind: "warn",
          text: `Lunch started, but location was unavailable (${location.note || "permission denied"}). Time was saved.`,
        });
      } else {
        setFeedback({ kind: "ok", text: "Lunch started with GPS location recorded." });
      }
    } catch (err) {
      setFeedback({
        kind: "err",
        text: err instanceof Error ? err.message : "Could not start lunch.",
      });
    } finally {
      setActing(false);
    }
  }

  async function handleEndLunch() {
    if (!session || !isSupervisorSession(session) || !todaySummary.activeRecord) return;
    setActing(true);
    setFeedback(null);
    try {
      const location = await captureBrowserLunchLocation();
      await endLunchSession({
        record: todaySummary.activeRecord,
        location,
        actorName: session.name,
        actorRole: "SUPERVISOR",
      });
      if (location.status === "UNAVAILABLE") {
        setFeedback({
          kind: "warn",
          text: `Lunch ended, but location was unavailable (${location.note || "permission denied"}). Time was saved.`,
        });
      } else {
        setFeedback({ kind: "ok", text: "Lunch ended and saved with GPS location." });
      }
    } catch (err) {
      setFeedback({
        kind: "err",
        text: err instanceof Error ? err.message : "Could not end lunch.",
      });
    } finally {
      setActing(false);
    }
  }

  if (!session || !isSupervisorSession(session)) {
    return (
      <div className="surface p-6 text-sm text-[var(--text-muted)]">
        Supervisor login required.
      </div>
    );
  }

  const activeRecord = todaySummary.activeRecord;
  const completedToday = !activeRecord && todaySummary.status === "COMPLETED";

  return (
    <div className="space-y-5 lg:space-y-6">
      <PageToolbar title="My Lunch" />

      {schedule?.alarmActive && (
        <div className="flex items-center gap-3 rounded-2xl border border-danger/40 bg-danger/10 px-4 py-3 text-sm font-bold text-danger animate-pulseSoft">
          <Bell size={18} className="shrink-0" />
          <span>Admin is ringing your lunch alarm. Please return to work.</span>
        </div>
      )}

      {/* Current Lunch Control Card */}
      <div className="surface overflow-hidden">
        <div className="bg-gradient-to-r from-ink/[0.03] via-transparent to-jade-soft/30 p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-jade-soft text-jade-deep">
                <UtensilsCrossed size={20} />
              </div>
              <div>
                <h2 className="font-display text-lg font-bold text-ink">Lunch Break Tracker</h2>
              </div>
            </div>
            <LunchStatusBadge status={todaySummary.status} />
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-[var(--border)] bg-white p-4">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                Assigned Schedule
              </p>
              <p className="mt-1 font-display text-base font-bold text-ink">
                {schedule
                  ? formatScheduleRange(schedule.scheduledStartTime, schedule.scheduledEndTime)
                  : "Not assigned yet"}
              </p>
            </div>
            <div className="rounded-xl border border-[var(--border)] bg-white p-4">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                {activeRecord ? "Started At" : "Today's Total"}
              </p>
              <p className="mt-1 font-display text-base font-bold text-ink">
                {activeRecord
                  ? formatLunchTimestamp(activeRecord.actualStartTime)
                  : todaySummary.displayDurationMinutes != null
                    ? formatLunchDuration(todaySummary.displayDurationMinutes)
                    : "—"}
              </p>
            </div>
            <div className="rounded-xl border border-[var(--border)] bg-white p-4">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                Live Duration
              </p>
              <div className="mt-1">
                {activeRecord ? (
                  <LiveElapsedBadge
                    startEpochMs={activeRecord.actualStartTime}
                    nowEpochMs={nowMs}
                  />
                ) : (
                  <p className="font-display text-base font-bold text-[var(--text-faint)]">—</p>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {activeRecord ? (
              <button
                type="button"
                className="btn btn-ink w-full sm:w-auto sm:min-w-[200px]"
                disabled={acting || loading}
                onClick={() => void handleEndLunch()}
              >
                <Square size={15} />
                {acting ? "Ending…" : "End Lunch"}
              </button>
            ) : completedToday ? (
              <div className="flex w-full items-center gap-2.5 rounded-xl border border-jade/30 bg-jade-soft/70 px-4 py-3 text-sm font-semibold text-jade-deep">
                <CheckCircle2 size={18} className="shrink-0" />
                <span>Lunch completed for today. Next lunch available tomorrow.</span>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-primary w-full sm:w-auto sm:min-w-[200px]"
                disabled={acting || loading}
                onClick={() => void handleStartLunch()}
              >
                <Play size={16} />
                {acting ? "Starting…" : "Start Lunch"}
              </button>
            )}
          </div>

          {feedback && (
            <div
              className={`flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium ${
                feedback.kind === "ok"
                  ? "bg-jade-soft text-jade-deep"
                  : feedback.kind === "warn"
                    ? "border border-warning/30 bg-warning/10 text-[#8a5a10]"
                    : "border border-danger/25 bg-danger/5 text-danger"
              }`}
            >
              {feedback.kind === "warn" && <MapPinOff size={14} className="mt-0.5 shrink-0" />}
              <span>{feedback.text}</span>
            </div>
          )}
        </div>
      </div>

      {/* Previous Lunch History */}
      <section className="space-y-3">
        <div>
          <h3 className="font-display text-lg font-bold text-ink">My Lunch History</h3>
          <p className="text-xs text-[var(--text-muted)]">
            {records.length} record{records.length === 1 ? "" : "s"} grouped by date
          </p>
        </div>

        {loading ? (
          <div className="surface h-40 animate-pulse bg-white/70" />
        ) : grouped.length === 0 ? (
          <div className="surface flex flex-col items-center gap-2 px-6 py-12 text-center">
            <Clock size={22} className="text-[var(--text-faint)]" />
            <p className="text-sm font-semibold text-[var(--text)]">No lunch records yet</p>
            <p className="text-xs text-[var(--text-muted)]">
              Tap &ldquo;Start Lunch&rdquo; when your break begins.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {grouped.map((group) => (
              <div key={group.date} className="surface overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-mist)]/60 px-4 py-3 sm:px-5">
                  <div className="flex items-center gap-2">
                    <span className="rounded-lg bg-ink px-2.5 py-0.5 text-xs font-bold text-jade">
                      {group.day}
                    </span>
                    <span className="font-display text-sm font-bold text-ink">
                      {group.displayDate}
                    </span>
                  </div>
                </div>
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
                    const durationMins = isActive
                      ? null
                      : (rec.totalDuration ??
                        computeDurationMinutes(rec.actualStartTime, rec.actualEndTime));
                    return (
                      <div key={rec.id} className="p-4 sm:p-5 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <LunchStatusBadge status={isActive ? "IN_PROGRESS" : "COMPLETED"} />
                            <span className="text-xs text-[var(--text-muted)]">
                              Scheduled:{" "}
                              <strong className="text-[var(--text)]">
                                {formatScheduleRange(
                                  rec.scheduledStartSnapshot,
                                  rec.scheduledEndSnapshot
                                )}
                              </strong>
                            </span>
                          </div>
                          {isActive ? (
                            <LiveElapsedBadge
                              startEpochMs={rec.actualStartTime}
                              nowEpochMs={nowMs}
                            />
                          ) : (
                            <span className="text-xs font-bold text-jade-deep">
                              Total: {formatLunchDuration(durationMins)}
                            </span>
                          )}
                        </div>

                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1.5">
                            <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                              Logout (Start Lunch)
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-display text-sm font-bold text-ink">
                                {formatLunchTimestamp(rec.actualStartTime)}
                              </span>
                              <LunchDiffPill diff={logoutDiff} />
                            </div>
                            <LunchLocationLink location={rec.startLocation} compact />
                          </div>

                          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1.5">
                            <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                              Login (End Lunch)
                            </p>
                            {isActive ? (
                              <p className="text-xs italic text-[var(--text-faint)]">
                                Pending return…
                              </p>
                            ) : (
                              <>
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-display text-sm font-bold text-ink">
                                    {formatLunchTimestamp(rec.actualEndTime)}
                                  </span>
                                  <LunchDiffPill diff={loginDiff} />
                                </div>
                                <LunchLocationLink location={rec.endLocation} compact />
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
