"use client";

import { useEffect, useState } from "react";
import { Clock, ExternalLink, MapPin, MapPinOff } from "lucide-react";
import type { LunchLocation, Role } from "@/lib/types";
import {
  formatLiveElapsed,
  mapsUrlForLunchLocation,
  type TimeDiffInfo,
  type TodayLunchStatus,
  todayLunchStatusLabel,
} from "@/lib/lunch-utils";

export function useNowTick(enabled: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [enabled, intervalMs]);
  return now;
}

export function LunchAvatar({
  name,
  photoUrl,
  size = "md",
}: {
  name: string;
  photoUrl?: string;
  size?: "sm" | "md" | "lg";
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const validPhoto =
    Boolean(photoUrl?.trim()) &&
    !imgFailed &&
    (photoUrl!.startsWith("http") || photoUrl!.startsWith("data:") || photoUrl!.startsWith("/"));

  const dims =
    size === "lg"
      ? "h-14 w-14 text-lg rounded-2xl"
      : size === "sm"
        ? "h-9 w-9 text-xs rounded-xl"
        : "h-12 w-12 text-base rounded-2xl";

  if (validPhoto) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={photoUrl}
        alt={name}
        onError={() => setImgFailed(true)}
        className={`${dims} shrink-0 border border-[var(--border)] object-cover`}
      />
    );
  }

  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p.charAt(0).toUpperCase())
    .join("") || "?";

  return (
    <div
      className={`${dims} flex shrink-0 items-center justify-center bg-gradient-to-br from-ink to-ink-soft font-display font-bold text-jade shadow-sm`}
    >
      {initials}
    </div>
  );
}

export function LunchRoleBadge({ role }: { role: Role }) {
  if (role === "SUPERVISOR") {
    return <span className="badge badge-warn">Supervisor</span>;
  }
  return <span className="badge badge-success">Staff</span>;
}

export function LunchStatusBadge({ status }: { status: TodayLunchStatus }) {
  if (status === "IN_PROGRESS") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-warning/30 bg-warning/15 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-[#9a6b10]">
        <span className="h-1.5 w-1.5 animate-pulseSoft rounded-full bg-warning" />
        {todayLunchStatusLabel(status)}
      </span>
    );
  }
  if (status === "COMPLETED") {
    return <span className="badge badge-success">{todayLunchStatusLabel(status)}</span>;
  }
  return <span className="badge badge-neutral">{todayLunchStatusLabel(status)}</span>;
}

export function LunchDiffPill({ diff }: { diff: TimeDiffInfo | null }) {
  if (!diff) {
    return <span className="text-xs text-[var(--text-faint)]">—</span>;
  }
  if (diff.kind === "ON_TIME") {
    return (
      <span className="inline-flex items-center rounded-full bg-jade-soft px-2 py-0.5 text-[11px] font-semibold text-jade-deep">
        {diff.label}
      </span>
    );
  }
  if (diff.kind === "EARLY") {
    return (
      <span className="inline-flex items-center rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-700 border border-sky-200/70">
        {diff.label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 border border-amber-200/80">
      {diff.label}
    </span>
  );
}

export function LunchLocationLink({
  location,
  pending = false,
  compact = false,
}: {
  location?: LunchLocation | null;
  pending?: boolean;
  compact?: boolean;
}) {
  if (pending) {
    return (
      <span className="inline-flex items-center gap-1 text-xs italic text-[var(--text-faint)]">
        <Clock size={12} />
        Pending return
      </span>
    );
  }

  const url = mapsUrlForLunchLocation(location);
  if (!url || !location) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-warning">
        <MapPinOff size={12} className="shrink-0" />
        <span>
          Location unavailable
          {!compact && location?.note ? ` · ${location.note}` : ""}
        </span>
      </span>
    );
  }

  const acc =
    typeof location.accuracy === "number" && Number.isFinite(location.accuracy)
      ? `±${Math.round(location.accuracy)}m`
      : null;

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs font-medium text-jade-deep underline-offset-2 hover:underline"
      onClick={(e) => e.stopPropagation()}
    >
      <MapPin size={12} className="shrink-0" />
      <span>{compact ? "Open Map" : "View on Google Maps"}</span>
      {acc && <span className="text-[11px] font-normal text-[var(--text-muted)]">({acc})</span>}
      <ExternalLink size={10} className="shrink-0 opacity-70" />
    </a>
  );
}

export function LiveElapsedBadge({
  startEpochMs,
  nowEpochMs,
}: {
  startEpochMs: number;
  nowEpochMs: number;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-warning/15 px-2.5 py-0.5 font-mono text-xs font-bold text-[#9a6b10] tabular-nums">
      <Clock size={12} />
      {formatLiveElapsed(startEpochMs, nowEpochMs)}
    </span>
  );
}
