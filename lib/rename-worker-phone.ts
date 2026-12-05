import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  where,
  writeBatch,
  type DocumentData,
} from "firebase/firestore";
import { getDb } from "@/lib/firebase";

type DocRef = ReturnType<typeof doc>;

const BATCH_LIMIT = 400;

async function commitBatches(
  ops: Array<(batch: ReturnType<typeof writeBatch>) => void>
): Promise<void> {
  if (ops.length === 0) return;
  const db = getDb();
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    ops.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
    await batch.commit();
  }
}

function normalizePhone(raw: string): string {
  return raw.trim().replace(/\s+/g, "");
}

/**
 * Move a brother from oldPhone → newPhone and rewrite every linked record.
 * Preserves attendance, salary, hisaab, repairs, pickups/returns, holidays, etc.
 * Old login stops working; they must sign in with the new number.
 */
export async function renameWorkerPhone(
  oldPhoneRaw: string,
  newPhoneRaw: string
): Promise<{ rewritten: number }> {
  const oldPhone = normalizePhone(oldPhoneRaw);
  const newPhone = normalizePhone(newPhoneRaw);
  if (!oldPhone || !newPhone) throw new Error("Old and new mobile numbers are required.");
  if (oldPhone === newPhone) return { rewritten: 0 };
  if (!/^\d{8,15}$/.test(newPhone)) {
    throw new Error("Enter a valid mobile number (digits only).");
  }

  const db = getDb();
  const oldEmpRef = doc(db, "employees", oldPhone);
  const newEmpRef = doc(db, "employees", newPhone);
  const [oldSnap, newSnap] = await Promise.all([getDoc(oldEmpRef), getDoc(newEmpRef)]);
  if (!oldSnap.exists()) throw new Error("Brother not found for the current mobile number.");
  if (newSnap.exists()) throw new Error("That mobile number is already registered.");

  const oldData = oldSnap.data() as DocumentData;
  const profileRef = doc(db, "employee_profiles", oldPhone);
  const profileSnap = await getDoc(profileRef);

  const [
    attendanceSnap,
    salarySnap,
    ordersSnap,
    kharchaPaySnap,
    repairsSnap,
    approvalsAsKaarigerSnap,
    approvalsAsVerifierSnap,
    pickupSnap,
    returnSnap,
    calendarSnap,
    rawBillsSnap,
  ] = await Promise.all([
    getDocs(query(collection(db, "attendance"), where("employeeId", "==", oldPhone))),
    getDocs(query(collection(db, "payments"), where("employeeId", "==", oldPhone))),
    getDocs(query(collection(db, "kaariger_orders"), where("kaarigerId", "==", oldPhone))),
    getDocs(query(collection(db, "kaariger_payments"), where("kaarigerId", "==", oldPhone))),
    getDocs(query(collection(db, "order_repairs"), where("kaarigerId", "==", oldPhone))),
    getDocs(
      query(collection(db, "order_approval_records"), where("kaarigerId", "==", oldPhone))
    ),
    getDocs(
      query(collection(db, "order_approval_records"), where("verifiedByPhone", "==", oldPhone))
    ),
    getDocs(query(collection(db, "pickup_records"), where("staffId", "==", oldPhone))),
    getDocs(query(collection(db, "return_records"), where("staffId", "==", oldPhone))),
    getDocs(collection(db, "calendar_days")),
    getDocs(collection(db, "raw_material_bills")),
  ]);

  const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  let rewritten = 0;

  // New employee doc (full copy with updated identity).
  ops.push((batch) => {
    batch.set(newEmpRef, {
      ...oldData,
      id: newPhone,
      phone: newPhone,
    });
  });
  rewritten++;

  if (profileSnap.exists()) {
    const pdata = profileSnap.data() as DocumentData;
    ops.push((batch) => {
      batch.set(doc(db, "employee_profiles", newPhone), {
        ...pdata,
        phone: newPhone,
        id: newPhone,
      });
      batch.delete(profileRef);
    });
    rewritten++;
  }

  // Attendance docs use id = `{employeeId}_{date}` — rewrite id + employeeId.
  for (const d of attendanceSnap.docs) {
    const data = d.data() as DocumentData;
    const date =
      (typeof data.date === "string" && data.date) ||
      d.id.replace(`${oldPhone}_`, "").replace(/^_/, "") ||
      "";
    if (!date) continue;
    const newId = `${newPhone}_${date}`;
    const payload = { ...data, id: newId, employeeId: newPhone };
    ops.push((batch) => {
      batch.set(doc(db, "attendance", newId), payload);
      batch.delete(d.ref);
    });
    rewritten++;
  }

  function patchField(refs: { ref: DocRef; patch: Record<string, unknown> }[]) {
    for (const item of refs) {
      ops.push((batch) => batch.update(item.ref, item.patch));
      rewritten++;
    }
  }

  patchField(salarySnap.docs.map((d) => ({ ref: d.ref, patch: { employeeId: newPhone } })));
  patchField(ordersSnap.docs.map((d) => ({ ref: d.ref, patch: { kaarigerId: newPhone } })));
  patchField(kharchaPaySnap.docs.map((d) => ({ ref: d.ref, patch: { kaarigerId: newPhone } })));
  patchField(repairsSnap.docs.map((d) => ({ ref: d.ref, patch: { kaarigerId: newPhone } })));
  patchField(pickupSnap.docs.map((d) => ({ ref: d.ref, patch: { staffId: newPhone } })));
  patchField(returnSnap.docs.map((d) => ({ ref: d.ref, patch: { staffId: newPhone } })));

  const approvalSeen = new Set<string>();
  for (const d of [...approvalsAsKaarigerSnap.docs, ...approvalsAsVerifierSnap.docs]) {
    if (approvalSeen.has(d.id)) continue;
    approvalSeen.add(d.id);
    const data = d.data() as DocumentData;
    const patch: Record<string, unknown> = {};
    if (data.kaarigerId === oldPhone) patch.kaarigerId = newPhone;
    if (data.verifiedByPhone === oldPhone) patch.verifiedByPhone = newPhone;
    if (Object.keys(patch).length === 0) continue;
    ops.push((batch) => batch.update(d.ref, patch));
    rewritten++;
  }

  for (const d of calendarSnap.docs) {
    const data = d.data() as DocumentData;
    const ids = Array.isArray(data.employeeIds) ? (data.employeeIds as string[]) : null;
    if (!ids || !ids.includes(oldPhone)) continue;
    const next = Array.from(new Set(ids.map((id) => (id === oldPhone ? newPhone : id))));
    ops.push((batch) => batch.update(d.ref, { employeeIds: next }));
    rewritten++;
  }

  for (const d of rawBillsSnap.docs) {
    const data = d.data() as DocumentData;
    const kaarigers = Array.isArray(data.kaarigers) ? (data.kaarigers as DocumentData[]) : null;
    if (!kaarigers?.some((k) => k?.kaarigerId === oldPhone)) continue;
    const next = kaarigers.map((k) =>
      k?.kaarigerId === oldPhone ? { ...k, kaarigerId: newPhone } : k
    );
    ops.push((batch) => batch.update(d.ref, { kaarigers: next }));
    rewritten++;
  }

  // Drop old employee last (after new copy is queued).
  ops.push((batch) => batch.delete(oldEmpRef));

  await commitBatches(ops);

  // Safety: ensure old employee gone even if a batch edge case skipped it.
  try {
    await deleteDoc(oldEmpRef);
  } catch {
    // already deleted
  }
  try {
    if (profileSnap.exists()) await deleteDoc(profileRef);
  } catch {
    // already deleted
  }

  // Ensure new employee exists even if batch partially failed before set.
  const verify = await getDoc(newEmpRef);
  if (!verify.exists()) {
    await setDoc(newEmpRef, { ...oldData, id: newPhone, phone: newPhone });
  }

  return { rewritten };
}
