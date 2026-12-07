import {
  collection,
  doc,
  getDocs,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { getDb } from "@/lib/firebase";
import { nowTimeStr, todayStr, uuid } from "@/lib/csv";
import {
  kharchaAdjustByOrderMap,
  orderKharchaBalance,
  orderKharchaCarryOut,
} from "@/lib/kaariger-hisaab";
import { pickLiveKaarigerBill, syncLiveKharchaCarryIn } from "@/lib/kaariger-repair";
import type {
  BalanceAdjustmentType,
  BalanceAdjustTarget,
  KaarigerOrder,
  KaarigerPayment,
} from "@/lib/types";

/** Sentinel orderId for kharcha paid against migration / old remaining balance. */
export const OPENING_ORDER_ID = "__opening__";

/** Sentinel orderId for payments against carried oldKharcha (weekly kharcha leftover). */
export const OLD_KHARCHA_ORDER_ID = "__old_kharcha__";

/** Sentinel orderId for manual Total Remaining adjustments (increase / decrease). */
export const BALANCE_ADJUST_ORDER_ID = "__balance_adjust__";

export function orderNetDeal(order: KaarigerOrder) {
  const deal = order.originalDealAmount ?? order.totalDealAmount;
  return Math.max(0, deal - (order.repairDeductionTotal || 0));
}

/** True when leftover kharcha was parked as credit / advance. */
export function isCreditPayment(p: { orderId: string; remarks?: string }) {
  const remarks = (p.remarks || "").toLowerCase();
  return (
    p.remarks === "Extra kharcha — carried as credit" ||
    remarks.includes("carried as credit") ||
    remarks.includes("credit carried")
  );
}

/** Manual Remaining adjustment — never treated as opening/kharcha pay. */
export function isRemainingAdjustment(p: {
  orderId: string;
  adjustmentType?: string | null;
  adjustTarget?: string | null;
}): boolean {
  return (
    p.orderId === BALANCE_ADJUST_ORDER_ID ||
    p.adjustTarget === "remaining"
  );
}

/** Manual Kharcha-box adjustment on a week bill. */
export function isKharchaAdjustment(p: {
  orderId: string;
  adjustmentType?: string | null;
  adjustTarget?: string | null;
}): boolean {
  if (p.adjustTarget === "kharcha") return true;
  if (p.adjustTarget === "remaining" || p.orderId === BALANCE_ADJUST_ORDER_ID) return false;
  return (
    (p.adjustmentType === "increase" || p.adjustmentType === "decrease") &&
    Boolean(p.orderId) &&
    p.orderId !== OPENING_ORDER_ID &&
    p.orderId !== OLD_KHARCHA_ORDER_ID
  );
}

/** Any manual Remaining or Kharcha adjustment. */
export function isBalanceAdjustment(p: {
  orderId: string;
  adjustmentType?: string | null;
  adjustTarget?: string | null;
}): boolean {
  return isRemainingAdjustment(p) || isKharchaAdjustment(p);
}

/** True when kharcha was applied to opening / old remaining (not credit ledger). */
export function isOpeningPayment(p: {
  orderId: string;
  remarks?: string;
  adjustmentType?: string | null;
}) {
  if (isBalanceAdjustment(p)) return false;
  if (isCreditPayment(p)) return false;
  if (isOldKharchaPayment(p)) return false;
  const remarks = p.remarks || "";
  return (
    p.orderId === OPENING_ORDER_ID ||
    remarks === "Opening / old remaining payment" ||
    remarks === "Old remaining payment" ||
    remarks === "Opening balance payment" ||
    remarks.toLowerCase().includes("old remaining") ||
    remarks.toLowerCase().includes("opening balance")
  );
}

/** Payments clearing carried weekly kharcha (sheet OLD KHARCHA). */
export function isOldKharchaPayment(p: {
  orderId: string;
  remarks?: string;
  adjustmentType?: string | null;
}) {
  if (isBalanceAdjustment(p)) return false;
  if (isCreditPayment(p)) return false;
  const remarks = (p.remarks || "").toLowerCase();
  return (
    p.orderId === OLD_KHARCHA_ORDER_ID ||
    remarks.includes("old kharcha") ||
    remarks.includes("carried kharcha")
  );
}

export type PaymentKind = "opening" | "old_kharcha" | "credit" | "bill" | "adjustment";

export function paymentKind(p: {
  orderId: string;
  remarks?: string;
  adjustmentType?: string | null;
  adjustTarget?: string | null;
}): PaymentKind {
  if (isBalanceAdjustment(p)) return "adjustment";
  if (isCreditPayment(p)) return "credit";
  if (isOldKharchaPayment(p)) return "old_kharcha";
  if (isOpeningPayment(p) || p.orderId === OPENING_ORDER_ID) return "opening";
  return "bill";
}

/** Human label for a kharcha row in Transactions. */
export function paymentLabel(
  p: {
    orderId: string;
    remarks?: string;
    adjustmentType?: string | null;
    adjustTarget?: string | null;
  },
  orderNameById: Map<string, string>
): string {
  const kind = paymentKind(p);
  if (kind === "adjustment") {
    if (isKharchaAdjustment(p)) {
      return p.adjustmentType === "increase" ? "Kharcha increase" : "Kharcha decrease";
    }
    return p.adjustmentType === "increase" ? "Balance increase" : "Balance decrease";
  }
  if (kind === "opening") return "Opening balance (purana baaki)";
  if (kind === "old_kharcha") return "Old kharcha (carry)";
  if (kind === "credit") return "Credit / advance";
  return orderNameById.get(p.orderId) || "Week kharcha";
}

/** Signed effect on Total Remaining for a payment row (remaining adjusts / opening pays). */
export function paymentRemainingDelta(p: {
  amount?: number;
  orderId: string;
  remarks?: string;
  adjustmentType?: string | null;
  adjustTarget?: string | null;
}): number {
  const amt = Math.max(0, p.amount || 0);
  if (isKharchaAdjustment(p)) return 0;
  if (isRemainingAdjustment(p)) {
    return p.adjustmentType === "increase" ? amt : -amt;
  }
  if (paymentKind(p) === "bill") return 0;
  if (paymentKind(p) === "credit") return 0;
  return -amt;
}

/** Default remarks written when admin leaves the note blank — hide these in the UI. */
const DEFAULT_PAYMENT_REMARKS = new Set([
  "week kharcha payment",
  "old kharcha payment",
  "opening balance payment",
  "opening / old remaining payment",
  "old remaining payment",
  "extra kharcha — carried as credit",
  "extra kharcha - carried as credit",
]);

/** Admin-entered note only (skips system default remarks). */
export function paymentDisplayNote(p: { remarks?: string }): string {
  const note = (p.remarks || "").trim();
  if (!note) return "";
  if (DEFAULT_PAYMENT_REMARKS.has(note.toLowerCase())) return "";
  return note;
}

export type PaymentGroup = {
  id: string;
  payments: KaarigerPayment[];
  total: number;
  createdAt: number;
  date: string;
  time: string;
  createdBy: string;
};

/** Group rows from one Pay click (payBatchId) or same date/time/by for older data. */
export function groupPayments(payments: KaarigerPayment[]): PaymentGroup[] {
  const buckets = new Map<string, KaarigerPayment[]>();
  for (const p of payments) {
    const batch = (p.payBatchId || "").trim();
    const key = batch
      ? `b:${batch}`
      : `t:${p.date}|${p.time}|${p.createdBy || ""}|${Math.floor((p.createdAt || 0) / 2000)}`;
    const list = buckets.get(key) || [];
    list.push(p);
    buckets.set(key, list);
  }
  const groups: PaymentGroup[] = [];
  Array.from(buckets.entries()).forEach(([key, list]) => {
    const sorted = [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const head = sorted[0];
    groups.push({
      id: key,
      payments: sorted,
      total: sorted.reduce((s, p) => s + Math.max(0, p.amount || 0), 0),
      createdAt: head.createdAt || 0,
      date: head.date || "",
      time: head.time || "",
      createdBy: head.createdBy || "",
    });
  });
  return groups.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`);
  });
}

function hasActiveWeekKharcha(orders: KaarigerOrder[]): KaarigerOrder | null {
  const live = pickLiveKaarigerBill(orders);
  if (!live || Math.max(0, live.kharchaGiven || 0) <= 0) return null;
  return live;
}

/**
 * Pay kharcha / remaining:
 * - preferTarget === "kharcha" → always hits the live week bill / Kharcha box
 *   (even if this week's budget is ₹0 — prior left / adjusts still live on the box).
 * - Default: if an active week has kharcha budget → hits Kharcha box only (can overpay).
 * - If no active kharcha, or preferTarget === "remaining" → cuts Total Remaining
 *   (openingBalance / oldKharcha). Extra beyond remaining becomes credit.
 */
export async function payKaarigerKharcha(opts: {
  kaarigerId: string;
  amount: number;
  remarks?: string;
  createdBy: string;
  openingBalance: number;
  creditBalance: number;
  oldKharcha?: number;
  orders?: KaarigerOrder[];
  payments?: KaarigerPayment[];
  standaloneRepairTotal?: number;
  /** Force settlement against Total Remaining even if a week kharcha box exists. */
  preferTarget?: "kharcha" | "remaining";
}): Promise<{
  message: string;
  oldKharchaApplied: number;
  openingApplied: number;
  orderApplied: number;
  creditAdded: number;
  kharchaBoxAfter: number;
  remainingAfter?: number;
  target: "kharcha" | "remaining";
}> {
  const amount = opts.amount;
  if (amount <= 0) throw new Error("Enter an amount greater than 0.");

  const db = getDb();
  let orders = opts.orders;
  let payments = opts.payments;

  if (!orders) {
    const snap = await getDocs(
      query(collection(db, "kaariger_orders"), where("kaarigerId", "==", opts.kaarigerId))
    );
    orders = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: (data.id as string) || d.id,
        kaarigerId: data.kaarigerId as string,
        kaarigerName: (data.kaarigerName as string) || "",
        productName: (data.productName as string) || "",
        targetQuantity: (data.targetQuantity as number) || 0,
        color: "",
        rawMaterials: [],
        totalDealAmount: (data.totalDealAmount as number) || 0,
        pricingType: (data.pricingType as "OVERALL" | "PER_PIECE") || "OVERALL",
        status: (data.status as string) === "APPROVED" ? "COMPLETED" : ((data.status as string) || "ASSIGNED"),
        approvedQuantity: (data.approvedQuantity as number) || 0,
        createdBy: (data.createdBy as string) || "",
        createdAt: (data.createdAt as number) || 0,
        originalDealAmount: data.originalDealAmount as number | undefined,
        repairDeductionTotal: (data.repairDeductionTotal as number) || 0,
        kharchaGiven: data.kharchaGiven as number | undefined,
        kharchaCarriedForward: data.kharchaCarriedForward as number | undefined,
        kharchaCarryIn: data.kharchaCarryIn as number | undefined,
        productsTotal: data.productsTotal as number | undefined,
        materialDeductionsTotal: data.materialDeductionsTotal as number | undefined,
      } satisfies KaarigerOrder;
    });
  }

  if (!payments) {
    const snap = await getDocs(
      query(collection(db, "kaariger_payments"), where("kaarigerId", "==", opts.kaarigerId))
    );
    payments = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: (data.id as string) || d.id,
        orderId: data.orderId as string,
        kaarigerId: data.kaarigerId as string,
        amount: (data.amount as number) || 0,
        date: (data.date as string) || "",
        time: (data.time as string) || "",
        remarks: data.remarks as string | undefined,
        createdBy: (data.createdBy as string) || "",
      } satisfies KaarigerPayment;
    });
  }

  const paidByOrder = new Map<string, number>();
  payments.forEach((p) => {
    if (
      isBalanceAdjustment(p) ||
      isCreditPayment(p) ||
      isOpeningPayment(p) ||
      isOldKharchaPayment(p)
    ) {
      return;
    }
    paidByOrder.set(p.orderId, (paidByOrder.get(p.orderId) || 0) + p.amount);
  });

  // Explicit Kharcha Pay must hit the live bill even when this week's budget is ₹0
  // (box can still hold prior left / adjustments). Otherwise fall back to Remaining.
  const liveBill = pickLiveKaarigerBill(orders);
  const weekOrder =
    opts.preferTarget === "kharcha" ? liveBill : hasActiveWeekKharcha(orders);
  const payRemaining =
    opts.preferTarget === "remaining" || (opts.preferTarget !== "kharcha" && !weekOrder);

  if (opts.preferTarget === "kharcha" && !weekOrder) {
    throw new Error("No live week bill to pay against Kharcha box.");
  }

  const note = opts.remarks?.trim() || "";
  const payBatchId = uuid();
  const batchCreatedAt = Date.now();
  const batchDate = todayStr();
  const batchTime = nowTimeStr();

  function paymentPayload(fields: {
    id: string;
    orderId: string;
    amount: number;
    remarks?: string;
  }) {
    const payload: Record<string, string | number> = {
      id: fields.id,
      orderId: fields.orderId,
      kaarigerId: opts.kaarigerId,
      amount: fields.amount,
      date: batchDate,
      time: batchTime,
      createdAt: batchCreatedAt,
      createdBy: opts.createdBy,
      payBatchId,
    };
    if (fields.remarks) payload.remarks = fields.remarks;
    return payload;
  }

  if (!payRemaining && weekOrder) {
    const alreadyPaid = paidByOrder.get(weekOrder.id) || 0;
    // Live carry = −(previous bill LEFT after its payments). Do not rebuild older weeks.
    const previous = [...orders]
      .filter(
        (o) =>
          o.id !== weekOrder.id &&
          o.status !== "CANCELLED" &&
          o.status !== "REJECTED"
      )
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    const adjustMap = kharchaAdjustByOrderMap(payments);
    const carryIn = previous
      ? orderKharchaCarryOut(
          previous,
          paidByOrder.get(previous.id) || 0,
          adjustMap.get(previous.id) || 0
        )
      : weekOrder.kharchaCarryIn || 0;
    if (Math.round((weekOrder.kharchaCarryIn || 0) * 100) !== Math.round(carryIn * 100)) {
      await updateDoc(doc(db, "kaariger_orders", weekOrder.id), { kharchaCarryIn: carryIn });
    }
    const weekForBox = { ...weekOrder, kharchaCarryIn: carryIn };
    const paymentId = uuid();
    await setDoc(
      doc(db, "kaariger_payments", paymentId),
      paymentPayload({
        id: paymentId,
        orderId: weekOrder.id,
        amount,
        remarks: note || "Week kharcha payment",
      })
    );
    await syncLiveKharchaCarryIn(orders, [
      ...payments,
      {
        id: paymentId,
        orderId: weekOrder.id,
        kaarigerId: opts.kaarigerId,
        amount,
        date: batchDate,
        time: batchTime,
        remarks: note || "Week kharcha payment",
        createdBy: opts.createdBy,
      },
    ]);

    const kharchaBoxAfter = orderKharchaBalance(
      weekForBox,
      alreadyPaid + amount,
      adjustMap.get(weekOrder.id) || 0
    );
    const boxLabel = Math.round(kharchaBoxAfter).toLocaleString("en-IN");
    const message = `Paid ₹${Math.round(amount).toLocaleString("en-IN")} · Kharcha box now ₹${boxLabel}${
      kharchaBoxAfter < 0 ? " (extra)" : ""
    }. Total Remaining unchanged.`;

    return {
      message,
      oldKharchaApplied: 0,
      openingApplied: 0,
      orderApplied: amount,
      creditAdded: 0,
      kharchaBoxAfter,
      target: "kharcha",
    };
  }

  // No active kharcha (or Pay against Remaining): cut opening / old remaining.
  let left = amount;
  let oldKharchaApplied = 0;
  let openingApplied = 0;
  let creditAdded = 0;

  const oldKharchaDue = Math.max(0, opts.oldKharcha || 0);
  if (oldKharchaDue > 0 && left > 0) {
    oldKharchaApplied = Math.min(left, oldKharchaDue);
    const paymentId = uuid();
    await setDoc(
      doc(db, "kaariger_payments", paymentId),
      paymentPayload({
        id: paymentId,
        orderId: OLD_KHARCHA_ORDER_ID,
        amount: oldKharchaApplied,
        remarks: note || "Old kharcha payment",
      })
    );
    await updateDoc(doc(db, "employees", opts.kaarigerId), {
      oldKharcha: Math.max(0, oldKharchaDue - oldKharchaApplied),
    });
    left -= oldKharchaApplied;
  }

  let repairCover = Math.max(0, opts.standaloneRepairTotal || 0);
  const opening = Math.max(0, opts.openingBalance ?? 0);
  const openingCoveredByRepair = Math.min(opening, repairCover);
  repairCover -= openingCoveredByRepair;
  const openingDue = Math.max(0, opening - openingCoveredByRepair);
  if (openingDue > 0 && left > 0) {
    openingApplied = Math.min(left, openingDue);
    const paymentId = uuid();
    await setDoc(
      doc(db, "kaariger_payments", paymentId),
      paymentPayload({
        id: paymentId,
        orderId: OPENING_ORDER_ID,
        amount: openingApplied,
        remarks: note || "Opening balance payment",
      })
    );
    await updateDoc(doc(db, "employees", opts.kaarigerId), {
      openingBalance: Math.max(0, opening - openingApplied),
    });
    left -= openingApplied;
  }

  if (left > 0) {
    creditAdded = left;
    await updateDoc(doc(db, "employees", opts.kaarigerId), {
      creditBalance: Math.max(0, (opts.creditBalance || 0) + creditAdded),
    });
    const paymentId = uuid();
    await setDoc(
      doc(db, "kaariger_payments", paymentId),
      paymentPayload({
        id: paymentId,
        orderId: OPENING_ORDER_ID,
        amount: creditAdded,
        remarks: note || "Extra kharcha — carried as credit",
      })
    );
    left = 0;
  }

  const remCut = oldKharchaApplied + openingApplied;
  const remainingAfter = Math.max(
    0,
    opening -
      openingApplied +
      oldKharchaDue -
      oldKharchaApplied -
      Math.max(0, opts.standaloneRepairTotal || 0)
  );

  let message = "";
  if (remCut > 0 && creditAdded > 0) {
    message = `Paid ₹${Math.round(amount).toLocaleString("en-IN")} · Remaining −₹${Math.round(remCut).toLocaleString("en-IN")} · Credit ₹${Math.round(creditAdded).toLocaleString("en-IN")}.`;
  } else if (remCut > 0) {
    message = `Paid ₹${Math.round(amount).toLocaleString("en-IN")} · Total Remaining now ₹${Math.round(remainingAfter).toLocaleString("en-IN")}.`;
  } else if (creditAdded > 0) {
    message = `Paid ₹${Math.round(creditAdded).toLocaleString("en-IN")} — all as credit for next bill.`;
  } else {
    message = "Nothing was owed on Remaining — recorded as credit if any.";
  }

  return {
    message,
    oldKharchaApplied,
    openingApplied,
    orderApplied: 0,
    creditAdded,
    kharchaBoxAfter: 0,
    remainingAfter,
    target: "remaining",
  };
}

/**
 * Manual Total Remaining adjustment.
 * Writes a ledger row in `kaariger_payments` and updates `employees.openingBalance`
 * in one Firestore transaction. Does not touch bills, week kharcha, or credit.
 */
export async function adjustKaarigerRemaining(opts: {
  kaarigerId: string;
  type: BalanceAdjustmentType;
  amount: number;
  reason: string;
  createdBy: string;
}): Promise<{
  message: string;
  paymentId: string;
  previousRemaining: number;
  remainingAfter: number;
  type: BalanceAdjustmentType;
  amount: number;
}> {
  const amount = Math.round((Number(opts.amount) || 0) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Enter an amount greater than 0.");
  }
  const reason = opts.reason.trim();
  if (!reason) throw new Error("Reason is required for balance adjustments.");
  if (opts.type !== "increase" && opts.type !== "decrease") {
    throw new Error("Choose increase or decrease.");
  }
  const kaarigerId = opts.kaarigerId.trim();
  if (!kaarigerId) throw new Error("Kaariger not selected.");

  const db = getDb();
  const empRef = doc(db, "employees", kaarigerId);
  const paymentId = uuid();
  const paymentRef = doc(db, "kaariger_payments", paymentId);
  const createdAt = Date.now();
  const date = todayStr();
  const time = nowTimeStr();

  const result = await runTransaction(db, async (tx) => {
    const empSnap = await tx.get(empRef);
    if (!empSnap.exists()) throw new Error("Kaariger not found.");
    const previousRemaining = (empSnap.data().openingBalance as number) ?? 0;
    const remainingAfter =
      opts.type === "increase"
        ? previousRemaining + amount
        : previousRemaining - amount;

    tx.set(paymentRef, {
      id: paymentId,
      orderId: BALANCE_ADJUST_ORDER_ID,
      kaarigerId,
      amount,
      adjustmentType: opts.type,
      adjustTarget: "remaining" satisfies BalanceAdjustTarget,
      date,
      time,
      createdAt,
      createdBy: opts.createdBy,
      remarks: reason,
      payBatchId: paymentId,
    });
    tx.update(empRef, { openingBalance: remainingAfter });

    return { previousRemaining, remainingAfter };
  });

  const signed =
    opts.type === "increase"
      ? `+₹${Math.round(amount).toLocaleString("en-IN")}`
      : `−₹${Math.round(amount).toLocaleString("en-IN")}`;
  const message = `Remaining adjusted ${signed} · now ₹${Math.round(result.remainingAfter).toLocaleString("en-IN")}.`;

  return {
    message,
    paymentId,
    previousRemaining: result.previousRemaining,
    remainingAfter: result.remainingAfter,
    type: opts.type,
    amount,
  };
}

/**
 * Manual Kharcha-box adjustment on the live week bill.
 * Ledger row only — box recalculates from budget − carry − paid + adjusts.
 * Does not change Total Remaining, bills, or cash pays.
 */
export async function adjustKaarigerKharcha(opts: {
  kaarigerId: string;
  liveOrderId: string;
  type: BalanceAdjustmentType;
  amount: number;
  reason: string;
  createdBy: string;
  orders?: KaarigerOrder[];
  payments?: KaarigerPayment[];
}): Promise<{
  message: string;
  paymentId: string;
  previousBox: number;
  boxAfter: number;
  type: BalanceAdjustmentType;
  amount: number;
}> {
  const amount = Math.round((Number(opts.amount) || 0) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Enter an amount greater than 0.");
  }
  const reason = opts.reason.trim();
  if (!reason) throw new Error("Reason is required for balance adjustments.");
  if (opts.type !== "increase" && opts.type !== "decrease") {
    throw new Error("Choose increase or decrease.");
  }
  const kaarigerId = opts.kaarigerId.trim();
  const liveOrderId = opts.liveOrderId.trim();
  if (!kaarigerId) throw new Error("Kaariger not selected.");
  if (!liveOrderId) throw new Error("No live week bill to adjust.");

  const db = getDb();
  const orderRef = doc(db, "kaariger_orders", liveOrderId);
  const paymentId = uuid();
  const paymentRef = doc(db, "kaariger_payments", paymentId);
  const createdAt = Date.now();
  const date = todayStr();
  const time = nowTimeStr();

  const result = await runTransaction(db, async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists()) throw new Error("Live week bill not found.");
    const orderData = orderSnap.data();
    if ((orderData.kaarigerId as string) !== kaarigerId) {
      throw new Error("Bill does not belong to this kaariger.");
    }

    const liveOrder = {
      id: liveOrderId,
      kaarigerId,
      kaarigerName: (orderData.kaarigerName as string) || "",
      productName: (orderData.productName as string) || "",
      targetQuantity: (orderData.targetQuantity as number) || 0,
      color: "",
      rawMaterials: [],
      totalDealAmount: (orderData.totalDealAmount as number) || 0,
      pricingType: "PER_PIECE" as const,
      status: (orderData.status as string) || "ASSIGNED",
      approvedQuantity: 0,
      createdBy: (orderData.createdBy as string) || "",
      createdAt: (orderData.createdAt as number) || 0,
      kharchaGiven: orderData.kharchaGiven as number | undefined,
      kharchaCarryIn: orderData.kharchaCarryIn as number | undefined,
      kharchaCarriedForward: orderData.kharchaCarriedForward as number | undefined,
    } satisfies KaarigerOrder;

    const existingPayments = opts.payments || [];
    const paidMap = new Map<string, number>();
    existingPayments.forEach((p) => {
      if (
        isBalanceAdjustment(p) ||
        isCreditPayment(p) ||
        isOpeningPayment(p) ||
        isOldKharchaPayment(p)
      ) {
        return;
      }
      paidMap.set(p.orderId, (paidMap.get(p.orderId) || 0) + Math.max(0, p.amount || 0));
    });
    const adjustMap = kharchaAdjustByOrderMap(existingPayments);
    const previousBox = orderKharchaBalance(
      liveOrder,
      paidMap.get(liveOrderId) || 0,
      adjustMap.get(liveOrderId) || 0
    );
    const boxAfter =
      opts.type === "increase" ? previousBox + amount : previousBox - amount;

    tx.set(paymentRef, {
      id: paymentId,
      orderId: liveOrderId,
      kaarigerId,
      amount,
      adjustmentType: opts.type,
      adjustTarget: "kharcha" satisfies BalanceAdjustTarget,
      date,
      time,
      createdAt,
      createdBy: opts.createdBy,
      remarks: reason,
      payBatchId: paymentId,
    });

    return { previousBox, boxAfter, liveOrder };
  });

  if (opts.orders) {
    await syncLiveKharchaCarryIn(opts.orders, [
      ...((opts.payments || []) as KaarigerPayment[]),
      {
        id: paymentId,
        orderId: liveOrderId,
        kaarigerId,
        amount,
        date,
        time,
        createdAt,
        createdBy: opts.createdBy,
        remarks: reason,
        adjustmentType: opts.type,
        adjustTarget: "kharcha",
        payBatchId: paymentId,
      },
    ]);
  }

  const signed =
    opts.type === "increase"
      ? `+₹${Math.round(amount).toLocaleString("en-IN")}`
      : `−₹${Math.round(amount).toLocaleString("en-IN")}`;
  const message = `Kharcha box adjusted ${signed} · now ₹${Math.round(result.boxAfter).toLocaleString("en-IN")}${
    result.boxAfter < 0 ? " (extra)" : ""
  }.`;

  return {
    message,
    paymentId,
    previousBox: result.previousBox,
    boxAfter: result.boxAfter,
    type: opts.type,
    amount,
  };
}
