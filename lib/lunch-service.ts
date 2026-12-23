import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { getDb } from "./firebase";
import { todayStr, uuid } from "./csv";
import type {
  EmployeeLunchSettings,
  LunchAuditEntry,
  LunchLocation,
  LunchRecord,
} from "./types";
import {
  computeDurationMinutes,
  formatLocationSummary,
  formatLunchTimestamp,
  formatScheduleRange,
  isLunchLocationEqual,
  normalizeScheduleTime,
} from "./lunch-utils";

export const LUNCH_SETTINGS_COLLECTION = "EmployeeLunchSettings";
export const LUNCH_RECORDS_COLLECTION = "LunchRecords";
export const LUNCH_AUDIT_LOGS_COLLECTION = "LunchAuditLogs";

function cleanLocationForFirestore(loc: LunchLocation | null | undefined): LunchLocation {
  if (!loc || loc.status !== "CAPTURED" || loc.latitude == null || loc.longitude == null) {
    const out: LunchLocation = { status: "UNAVAILABLE" };
    if (loc?.note?.trim()) out.note = loc.note.trim();
    return out;
  }
  const out: LunchLocation = {
    status: "CAPTURED",
    latitude: Number(loc.latitude),
    longitude: Number(loc.longitude),
  };
  if (typeof loc.accuracy === "number" && Number.isFinite(loc.accuracy)) {
    out.accuracy = Number(loc.accuracy);
  }
  return out;
}

function makeAuditEntry(
  action: LunchAuditEntry["action"],
  by: string,
  byRole: LunchAuditEntry["byRole"],
  summary: string,
  changes?: string[],
  note?: string
): LunchAuditEntry {
  const entry: LunchAuditEntry = {
    id: uuid(),
    action,
    by,
    byRole,
    at: Date.now(),
    summary,
  };
  if (changes && changes.length > 0) entry.changes = changes;
  if (note?.trim()) entry.note = note.trim();
  return entry;
}

/** Save or update an employee's individual lunch schedule (prospective only). */
export async function saveEmployeeLunchSchedule(
  employeeId: string,
  scheduledStartTime: string,
  scheduledEndTime: string,
  updatedBy: string
): Promise<EmployeeLunchSettings> {
  const start = normalizeScheduleTime(scheduledStartTime);
  const end = normalizeScheduleTime(scheduledEndTime);
  if (!start || !end || end <= start) {
    throw new Error("Lunch end time must be after start time.");
  }
  const payload: EmployeeLunchSettings = {
    employeeId,
    scheduledStartTime: start,
    scheduledEndTime: end,
    updatedAt: Date.now(),
    updatedBy,
  };
  await setDoc(doc(getDb(), LUNCH_SETTINGS_COLLECTION, employeeId), payload, { merge: true });
  return payload;
}

/** Check Firestore for any active (IN_PROGRESS) lunch session for this employee. */
export async function findActiveLunchSession(employeeId: string): Promise<string | null> {
  const q = query(
    collection(getDb(), LUNCH_RECORDS_COLLECTION),
    where("employeeId", "==", employeeId),
    where("status", "==", "IN_PROGRESS")
  );
  const snap = await getDocs(q);
  const active = snap.docs.find((d) => !d.data().actualEndTime);
  return active ? active.id : null;
}

/** Start a lunch session for a Supervisor (web). Prevents simultaneous active sessions. */
export async function startLunchSession(params: {
  employeeId: string;
  schedule: EmployeeLunchSettings | null;
  location: LunchLocation;
  actorName: string;
  actorRole: "SUPERVISOR" | "STAFF";
}): Promise<LunchRecord> {
  const activeId = await findActiveLunchSession(params.employeeId);
  if (activeId) {
    throw new Error("You already have an active lunch session. Please end it first.");
  }

  const now = Date.now();
  const lunchDate = todayStr();
  const recordId = uuid();
  const scheduledStartSnapshot = params.schedule?.scheduledStartTime || "";
  const scheduledEndSnapshot = params.schedule?.scheduledEndTime || "";
  const startLocation = cleanLocationForFirestore(params.location);

  const auditEntry = makeAuditEntry(
    "STARTED",
    params.actorName,
    params.actorRole,
    `Started lunch at ${formatLunchTimestamp(now)}`
  );

  const record: LunchRecord = {
    id: recordId,
    employeeId: params.employeeId,
    lunchDate,
    scheduledStartSnapshot,
    scheduledEndSnapshot,
    actualStartTime: now,
    actualEndTime: null,
    startLocation,
    endLocation: null,
    totalDuration: null,
    status: "IN_PROGRESS",
    createdAt: now,
    updatedAt: now,
    modifiedBy: params.actorName,
    auditHistory: [auditEntry],
  };

  await setDoc(doc(getDb(), LUNCH_RECORDS_COLLECTION, recordId), record);
  return record;
}

/** End an active lunch session. */
export async function endLunchSession(params: {
  record: LunchRecord;
  location: LunchLocation;
  actorName: string;
  actorRole: "SUPERVISOR" | "STAFF";
}): Promise<void> {
  if (params.record.status !== "IN_PROGRESS" || params.record.actualEndTime != null) {
    throw new Error("This lunch session is already completed.");
  }
  const now = Date.now();
  const endLocation = cleanLocationForFirestore(params.location);
  const totalDuration = computeDurationMinutes(params.record.actualStartTime, now) ?? 0;

  const auditEntry = makeAuditEntry(
    "ENDED",
    params.actorName,
    params.actorRole,
    `Ended lunch at ${formatLunchTimestamp(now)} (${totalDuration} min)`
  );

  const nextAudit = [auditEntry, ...(params.record.auditHistory || [])];

  await setDoc(
    doc(getDb(), LUNCH_RECORDS_COLLECTION, params.record.id),
    {
      actualEndTime: now,
      endLocation,
      totalDuration,
      status: "COMPLETED",
      updatedAt: now,
      modifiedBy: params.actorName,
      auditHistory: nextAudit,
    },
    { merge: true }
  );
}

/** Admin manually adds a lunch record (completed or active). */
export async function adminAddLunchRecord(params: {
  employeeId: string;
  lunchDate: string;
  scheduledStartSnapshot: string;
  scheduledEndSnapshot: string;
  actualStartTime: number;
  actualEndTime: number | null;
  startLocation: LunchLocation;
  endLocation: LunchLocation | null;
  adminName: string;
  note?: string;
}): Promise<LunchRecord> {
  if (params.actualEndTime == null) {
    const activeId = await findActiveLunchSession(params.employeeId);
    if (activeId) {
      throw new Error(
        "This employee already has an active lunch session. End or edit that session before adding another active one."
      );
    }
  } else if (params.actualEndTime < params.actualStartTime) {
    throw new Error("Login (end) time must be on or after logout (start) time.");
  }

  const now = Date.now();
  const recordId = uuid();
  const status = params.actualEndTime == null ? "IN_PROGRESS" : "COMPLETED";
  const totalDuration =
    params.actualEndTime == null
      ? null
      : computeDurationMinutes(params.actualStartTime, params.actualEndTime);

  const auditEntry = makeAuditEntry(
    "ADMIN_CREATED",
    params.adminName,
    "ADMIN",
    `Manually added ${status === "IN_PROGRESS" ? "active" : "completed"} lunch record`,
    [
      `Schedule: ${formatScheduleRange(params.scheduledStartSnapshot, params.scheduledEndSnapshot)}`,
      `Logout: ${formatLunchTimestamp(params.actualStartTime)}`,
      params.actualEndTime
        ? `Login: ${formatLunchTimestamp(params.actualEndTime)}`
        : "Login: Pending",
    ],
    params.note
  );

  const record: LunchRecord = {
    id: recordId,
    employeeId: params.employeeId,
    lunchDate: params.lunchDate,
    scheduledStartSnapshot: normalizeScheduleTime(params.scheduledStartSnapshot),
    scheduledEndSnapshot: normalizeScheduleTime(params.scheduledEndSnapshot),
    actualStartTime: params.actualStartTime,
    actualEndTime: params.actualEndTime,
    startLocation: cleanLocationForFirestore(params.startLocation),
    endLocation:
      params.actualEndTime == null ? null : cleanLocationForFirestore(params.endLocation),
    totalDuration,
    status,
    createdAt: now,
    updatedAt: now,
    modifiedBy: params.adminName,
    auditHistory: [auditEntry],
  };

  const batch = writeBatch(getDb());
  batch.set(doc(getDb(), LUNCH_RECORDS_COLLECTION, recordId), record);
  batch.set(doc(getDb(), LUNCH_AUDIT_LOGS_COLLECTION, auditEntry.id), {
    ...auditEntry,
    recordId,
    employeeId: params.employeeId,
    lunchDate: params.lunchDate,
  });
  await batch.commit();
  return record;
}

/** Admin edits an existing lunch record and records a detailed audit trail. */
export async function adminUpdateLunchRecord(params: {
  existing: LunchRecord;
  lunchDate: string;
  scheduledStartSnapshot: string;
  scheduledEndSnapshot: string;
  actualStartTime: number;
  actualEndTime: number | null;
  startLocation: LunchLocation;
  endLocation: LunchLocation | null;
  adminName: string;
  note?: string;
}): Promise<void> {
  if (params.actualEndTime != null && params.actualEndTime < params.actualStartTime) {
    throw new Error("Login (end) time must be on or after logout (start) time.");
  }

  const startSnap = normalizeScheduleTime(params.scheduledStartSnapshot);
  const endSnap = normalizeScheduleTime(params.scheduledEndSnapshot);
  const startLoc = cleanLocationForFirestore(params.startLocation);
  const endLoc =
    params.actualEndTime == null ? null : cleanLocationForFirestore(params.endLocation);

  if (params.actualEndTime == null && params.existing.status !== "IN_PROGRESS") {
    const activeId = await findActiveLunchSession(params.existing.employeeId);
    if (activeId && activeId !== params.existing.id) {
      throw new Error("Another active lunch session already exists for this employee.");
    }
  }

  const changes: string[] = [];
  if (params.existing.lunchDate !== params.lunchDate) {
    changes.push(`Date: ${params.existing.lunchDate} → ${params.lunchDate}`);
  }
  if (
    params.existing.scheduledStartSnapshot !== startSnap ||
    params.existing.scheduledEndSnapshot !== endSnap
  ) {
    changes.push(
      `Schedule: ${formatScheduleRange(params.existing.scheduledStartSnapshot, params.existing.scheduledEndSnapshot)} → ${formatScheduleRange(startSnap, endSnap)}`
    );
  }
  if (params.existing.actualStartTime !== params.actualStartTime) {
    changes.push(
      `Logout time: ${formatLunchTimestamp(params.existing.actualStartTime)} → ${formatLunchTimestamp(params.actualStartTime)}`
    );
  }
  if (params.existing.actualEndTime !== params.actualEndTime) {
    changes.push(
      `Login time: ${params.existing.actualEndTime ? formatLunchTimestamp(params.existing.actualEndTime) : "Pending"} → ${params.actualEndTime ? formatLunchTimestamp(params.actualEndTime) : "Pending"}`
    );
  }
  if (!isLunchLocationEqual(params.existing.startLocation, startLoc)) {
    changes.push(
      `Logout location: ${formatLocationSummary(params.existing.startLocation)} → ${formatLocationSummary(startLoc)}`
    );
  }
  if (!isLunchLocationEqual(params.existing.endLocation, endLoc)) {
    changes.push(
      `Login location: ${params.existing.endLocation ? formatLocationSummary(params.existing.endLocation) : "Pending"} → ${endLoc ? formatLocationSummary(endLoc) : "Pending"}`
    );
  }

  const now = Date.now();
  const status = params.actualEndTime == null ? "IN_PROGRESS" : "COMPLETED";
  const totalDuration =
    params.actualEndTime == null
      ? null
      : computeDurationMinutes(params.actualStartTime, params.actualEndTime);

  const auditEntry = makeAuditEntry(
    "ADMIN_EDITED",
    params.adminName,
    "ADMIN",
    changes.length > 0 ? `Updated ${changes.length} field(s)` : "Saved record review",
    changes,
    params.note
  );

  const nextAudit = [auditEntry, ...(params.existing.auditHistory || [])];

  const batch = writeBatch(getDb());
  batch.set(
    doc(getDb(), LUNCH_RECORDS_COLLECTION, params.existing.id),
    {
      lunchDate: params.lunchDate,
      scheduledStartSnapshot: startSnap,
      scheduledEndSnapshot: endSnap,
      actualStartTime: params.actualStartTime,
      actualEndTime: params.actualEndTime,
      startLocation: startLoc,
      endLocation: endLoc,
      totalDuration,
      status,
      updatedAt: now,
      modifiedBy: params.adminName,
      auditHistory: nextAudit,
    },
    { merge: true }
  );
  batch.set(doc(getDb(), LUNCH_AUDIT_LOGS_COLLECTION, auditEntry.id), {
    ...auditEntry,
    recordId: params.existing.id,
    employeeId: params.existing.employeeId,
    lunchDate: params.lunchDate,
  });
  await batch.commit();
}

/** Admin deletes a lunch record and preserves a permanent audit log entry. */
export async function adminDeleteLunchRecord(params: {
  record: LunchRecord;
  adminName: string;
  note?: string;
}): Promise<void> {
  const auditEntry = makeAuditEntry(
    "ADMIN_DELETED",
    params.adminName,
    "ADMIN",
    `Deleted lunch record for ${params.record.lunchDate}`,
    [
      `Schedule: ${formatScheduleRange(params.record.scheduledStartSnapshot, params.record.scheduledEndSnapshot)}`,
      `Logout: ${formatLunchTimestamp(params.record.actualStartTime)}`,
      `Login: ${params.record.actualEndTime ? formatLunchTimestamp(params.record.actualEndTime) : "Pending"}`,
    ],
    params.note
  );

  const batch = writeBatch(getDb());
  batch.delete(doc(getDb(), LUNCH_RECORDS_COLLECTION, params.record.id));
  batch.set(doc(getDb(), LUNCH_AUDIT_LOGS_COLLECTION, auditEntry.id), {
    ...auditEntry,
    recordId: params.record.id,
    employeeId: params.record.employeeId,
    lunchDate: params.record.lunchDate,
  });
  await batch.commit();
}

export { deleteDoc };
