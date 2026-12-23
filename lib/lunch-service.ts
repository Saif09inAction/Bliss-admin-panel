import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
  where,
} from "firebase/firestore";
import { getDb } from "./firebase";
import { todayStr, uuid } from "./csv";
import type { EmployeeLunchSettings, LunchLocation, LunchRecord } from "./types";
import { computeDurationMinutes, normalizeScheduleTime } from "./lunch-utils";

export const LUNCH_SETTINGS_COLLECTION = "EmployeeLunchSettings";
export const LUNCH_RECORDS_COLLECTION = "LunchRecords";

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

/** Toggle lunch alarm ON or OFF for an employee's device. */
export async function setEmployeeLunchAlarm(
  employeeId: string,
  active: boolean,
  adminName: string
): Promise<void> {
  await setDoc(
    doc(getDb(), LUNCH_SETTINGS_COLLECTION, employeeId),
    {
      employeeId,
      alarmActive: active,
      alarmTriggeredAt: active ? Date.now() : null,
      alarmTriggeredBy: active ? adminName : "",
      ...(active ? { alarmAckStatus: "", alarmAckAt: null } : {}),
    },
    { merge: true }
  );
}

/** Check Firestore if the employee already completed lunch on a given date. */
export async function hasCompletedLunchForDate(
  employeeId: string,
  lunchDate: string
): Promise<boolean> {
  const q = query(
    collection(getDb(), LUNCH_RECORDS_COLLECTION),
    where("employeeId", "==", employeeId),
    where("lunchDate", "==", lunchDate)
  );
  const snap = await getDocs(q);
  return snap.docs.some((d) => {
    const data = d.data();
    return data.status === "COMPLETED" || data.actualEndTime != null;
  });
}

/** Start a lunch session for a Supervisor (web). Allows only one lunch per day. */
export async function startLunchSession(params: {
  employeeId: string;
  schedule: EmployeeLunchSettings | null;
  location: LunchLocation;
  actorName: string;
  actorRole: "SUPERVISOR" | "STAFF";
}): Promise<LunchRecord> {
  const lunchDate = todayStr();
  const activeId = await findActiveLunchSession(params.employeeId);
  if (activeId) {
    throw new Error("You already have an active lunch session. Please end it first.");
  }
  const alreadyCompleted = await hasCompletedLunchForDate(params.employeeId, lunchDate);
  if (alreadyCompleted) {
    throw new Error("You have already completed lunch for today. You can start again tomorrow.");
  }

  const now = Date.now();
  const recordId = uuid();
  const scheduledStartSnapshot = params.schedule?.scheduledStartTime || "";
  const scheduledEndSnapshot = params.schedule?.scheduledEndTime || "";
  const startLocation = cleanLocationForFirestore(params.location);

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

  await setDoc(
    doc(getDb(), LUNCH_RECORDS_COLLECTION, params.record.id),
    {
      actualEndTime: now,
      endLocation,
      totalDuration,
      status: "COMPLETED",
      updatedAt: now,
      modifiedBy: params.actorName,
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
  };

  await setDoc(doc(getDb(), LUNCH_RECORDS_COLLECTION, recordId), record);
  return record;
}

/** Admin edits an existing lunch record. */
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

  const now = Date.now();
  const status = params.actualEndTime == null ? "IN_PROGRESS" : "COMPLETED";
  const totalDuration =
    params.actualEndTime == null
      ? null
      : computeDurationMinutes(params.actualStartTime, params.actualEndTime);

  await setDoc(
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
    },
    { merge: true }
  );
}

/** Permanently deletes a lunch record from Firestore. */
export async function adminDeleteLunchRecord(recordId: string): Promise<void> {
  await deleteDoc(doc(getDb(), LUNCH_RECORDS_COLLECTION, recordId));
}
