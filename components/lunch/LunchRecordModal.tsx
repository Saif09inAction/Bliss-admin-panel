"use client";

import { useEffect, useState } from "react";
import { ExternalLink, MapPin, X } from "lucide-react";
import type { EmployeeLunchSettings, LunchLocation, LunchRecord } from "@/lib/types";
import { todayStr } from "@/lib/csv";
import {
  mapsUrlForLunchLocation,
  parseEpochFromDateAndTime,
  timeInputValueFromEpoch,
} from "@/lib/lunch-utils";

type LocationFormState = {
  unavailable: boolean;
  lat: string;
  lng: string;
  accuracy: string;
  note: string;
};

function locationToForm(loc?: LunchLocation | null): LocationFormState {
  if (!loc || loc.status !== "CAPTURED" || loc.latitude == null || loc.longitude == null) {
    return {
      unavailable: true,
      lat: "",
      lng: "",
      accuracy: "",
      note: loc?.note || "",
    };
  }
  return {
    unavailable: false,
    lat: String(loc.latitude),
    lng: String(loc.longitude),
    accuracy: typeof loc.accuracy === "number" ? String(loc.accuracy) : "",
    note: "",
  };
}

function parseLocationForm(form: LocationFormState, label: string): LunchLocation {
  if (form.unavailable) {
    return {
      status: "UNAVAILABLE",
      note: form.note.trim() || "Marked unavailable by admin",
    };
  }
  const lat = Number(form.lat.trim());
  const lng = Number(form.lng.trim());
  if (!form.lat.trim() || !form.lng.trim() || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw new Error(`Enter valid latitude and longitude for ${label}, or mark it unavailable.`);
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new Error(`${label} coordinates are out of valid bounds.`);
  }
  const accRaw = form.accuracy.trim();
  const out: LunchLocation = {
    status: "CAPTURED",
    latitude: Number(lat.toFixed(6)),
    longitude: Number(lng.toFixed(6)),
  };
  if (accRaw) {
    const acc = Number(accRaw);
    if (Number.isNaN(acc) || acc < 0) {
      throw new Error(`Enter a valid GPS accuracy for ${label}.`);
    }
    out.accuracy = Number(acc.toFixed(1));
  }
  return out;
}

export interface LunchRecordFormValues {
  lunchDate: string;
  scheduledStartSnapshot: string;
  scheduledEndSnapshot: string;
  actualStartTime: number;
  actualEndTime: number | null;
  startLocation: LunchLocation;
  endLocation: LunchLocation | null;
  note: string;
}

export default function LunchRecordModal({
  open,
  mode,
  existing,
  defaultSchedule,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "add" | "edit";
  existing: LunchRecord | null;
  defaultSchedule: EmployeeLunchSettings | null;
  onClose: () => void;
  onSubmit: (values: LunchRecordFormValues) => Promise<void>;
}) {
  const [lunchDate, setLunchDate] = useState(todayStr());
  const [scheduledStart, setScheduledStart] = useState("14:00");
  const [scheduledEnd, setScheduledEnd] = useState("15:00");
  const [logoutTime, setLogoutTime] = useState("14:00");
  const [loginTime, setLoginTime] = useState("15:00");
  const [isActiveSession, setIsActiveSession] = useState(false);
  const [startLoc, setStartLoc] = useState<LocationFormState>(locationToForm(null));
  const [endLoc, setEndLoc] = useState<LocationFormState>(locationToForm(null));
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    setNote("");
    if (mode === "edit" && existing) {
      setLunchDate(existing.lunchDate);
      setScheduledStart(existing.scheduledStartSnapshot || defaultSchedule?.scheduledStartTime || "");
      setScheduledEnd(existing.scheduledEndSnapshot || defaultSchedule?.scheduledEndTime || "");
      setLogoutTime(timeInputValueFromEpoch(existing.actualStartTime));
      const active = existing.status === "IN_PROGRESS" && !existing.actualEndTime;
      setIsActiveSession(active);
      setLoginTime(active ? "" : timeInputValueFromEpoch(existing.actualEndTime));
      setStartLoc(locationToForm(existing.startLocation));
      setEndLoc(locationToForm(existing.endLocation));
    } else {
      setLunchDate(todayStr());
      const defStart = defaultSchedule?.scheduledStartTime || "14:00";
      const defEnd = defaultSchedule?.scheduledEndTime || "15:00";
      setScheduledStart(defStart);
      setScheduledEnd(defEnd);
      setLogoutTime(defStart);
      setLoginTime(defEnd);
      setIsActiveSession(false);
      setStartLoc(locationToForm(null));
      setEndLoc(locationToForm(null));
    }
  }, [open, mode, existing, defaultSchedule]);

  if (!open) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    try {
      if (!lunchDate) throw new Error("Select a lunch date.");
      if (scheduledStart && scheduledEnd && scheduledEnd <= scheduledStart) {
        throw new Error("Scheduled end time must be after scheduled start time.");
      }
      const actualStartTime = parseEpochFromDateAndTime(lunchDate, logoutTime);
      if (actualStartTime == null) {
        throw new Error("Enter a valid actual logout (start lunch) time.");
      }

      let actualEndTime: number | null = null;
      if (!isActiveSession) {
        if (!loginTime) {
          throw new Error("Enter actual login (end lunch) time, or mark session as active.");
        }
        actualEndTime = parseEpochFromDateAndTime(lunchDate, loginTime);
        if (actualEndTime == null) {
          throw new Error("Enter a valid actual login (end lunch) time.");
        }
        if (actualEndTime < actualStartTime) {
          throw new Error("Actual login time must be on or after actual logout time.");
        }
      }

      const parsedStartLoc = parseLocationForm(startLoc, "Logout Location");
      const parsedEndLoc = isActiveSession
        ? null
        : parseLocationForm(endLoc, "Login Location");

      setSaving(true);
      await onSubmit({
        lunchDate,
        scheduledStartSnapshot: scheduledStart,
        scheduledEndSnapshot: scheduledEnd,
        actualStartTime,
        actualEndTime,
        startLocation: parsedStartLoc,
        endLocation: parsedEndLoc,
        note: note.trim(),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save lunch record.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4">
      <div
        className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:rounded-2xl"
        role="dialog"
        aria-modal="true"
      >
        <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-4">
          <div>
            <h3 className="font-display text-lg font-bold text-ink">
              {mode === "edit" ? "Edit Lunch Record" : "Add Lunch Record"}
            </h3>
            <p className="text-xs text-[var(--text-muted)]">
              {mode === "edit"
                ? "Changes are logged in this record's audit history."
                : "Manually create a lunch record with schedule snapshot."}
            </p>
          </div>
          <button type="button" onClick={onClose} className="btn-icon !h-9 !w-9" aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="label">Date</label>
              <input
                type="date"
                className="input"
                value={lunchDate}
                onChange={(e) => setLunchDate(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="label">Scheduled Start</label>
              <input
                type="time"
                className="input"
                value={scheduledStart}
                onChange={(e) => setScheduledStart(e.target.value)}
              />
            </div>
            <div>
              <label className="label">Scheduled End</label>
              <input
                type="time"
                className="input"
                value={scheduledEnd}
                onChange={(e) => setScheduledEnd(e.target.value)}
              />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Actual Lunch Timings
              </p>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text)]">
                <input
                  type="checkbox"
                  checked={isActiveSession}
                  onChange={(e) => setIsActiveSession(e.target.checked)}
                  className="h-4 w-4 rounded border-[var(--border-strong)] accent-jade-deep"
                />
                Still on lunch (pending login)
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="label">Actual Logout (Start Lunch)</label>
                <input
                  type="time"
                  className="input"
                  value={logoutTime}
                  onChange={(e) => setLogoutTime(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="label">Actual Login (End Lunch)</label>
                <input
                  type="time"
                  className="input disabled:opacity-50"
                  value={isActiveSession ? "" : loginTime}
                  onChange={(e) => setLoginTime(e.target.value)}
                  disabled={isActiveSession}
                  required={!isActiveSession}
                />
              </div>
            </div>
          </div>

          <LocationEditorBlock
            title="Logout Location (Start Lunch)"
            value={startLoc}
            onChange={setStartLoc}
          />

          {!isActiveSession && (
            <LocationEditorBlock
              title="Login Location (End Lunch)"
              value={endLoc}
              onChange={setEndLoc}
            />
          )}

          <div>
            <label className="label">Admin Note / Reason (Audit Log)</label>
            <input
              type="text"
              className="input"
              placeholder={
                mode === "edit"
                  ? "e.g. Corrected forgot-to-end lunch time"
                  : "e.g. Phone battery died during lunch break"
              }
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          {error && (
            <div className="rounded-xl border border-danger/25 bg-danger/5 px-3.5 py-2.5 text-xs font-medium text-danger">
              {error}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--border)] pt-4">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "Saving…" : mode === "edit" ? "Save Changes" : "Add Record"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function LocationEditorBlock({
  title,
  value,
  onChange,
}: {
  title: string;
  value: LocationFormState;
  onChange: (next: LocationFormState) => void;
}) {
  const previewUrl =
    !value.unavailable && value.lat.trim() && value.lng.trim()
      ? mapsUrlForLunchLocation({
          status: "CAPTURED",
          latitude: Number(value.lat),
          longitude: Number(value.lng),
        })
      : null;

  return (
    <div className="rounded-xl border border-[var(--border)] bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MapPin size={14} className="text-jade-deep" />
          <p className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            {title}
          </p>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text)]">
          <input
            type="checkbox"
            checked={value.unavailable}
            onChange={(e) => onChange({ ...value, unavailable: e.target.checked })}
            className="h-4 w-4 rounded border-[var(--border-strong)] accent-warning"
          />
          Location unavailable
        </label>
      </div>

      {value.unavailable ? (
        <input
          type="text"
          className="input !py-2 !text-xs"
          placeholder="Optional note (e.g. Permission denied, GPS off)"
          value={value.note}
          onChange={(e) => onChange({ ...value, note: e.target.value })}
        />
      ) : (
        <div className="space-y-2">
          <div className="grid gap-2.5 sm:grid-cols-3">
            <div>
              <label className="label !text-[10px]">Latitude</label>
              <input
                type="number"
                step="any"
                className="input !py-2 !text-sm"
                placeholder="19.0760"
                value={value.lat}
                onChange={(e) => onChange({ ...value, lat: e.target.value })}
              />
            </div>
            <div>
              <label className="label !text-[10px]">Longitude</label>
              <input
                type="number"
                step="any"
                className="input !py-2 !text-sm"
                placeholder="72.8777"
                value={value.lng}
                onChange={(e) => onChange({ ...value, lng: e.target.value })}
              />
            </div>
            <div>
              <label className="label !text-[10px]">Accuracy (m)</label>
              <input
                type="number"
                step="any"
                className="input !py-2 !text-sm"
                placeholder="12"
                value={value.accuracy}
                onChange={(e) => onChange({ ...value, accuracy: e.target.value })}
              />
            </div>
          </div>
          {previewUrl && (
            <a
              href={previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs font-medium text-jade-deep hover:underline"
            >
              Preview on Google Maps
              <ExternalLink size={11} />
            </a>
          )}
        </div>
      )}
    </div>
  );
}
