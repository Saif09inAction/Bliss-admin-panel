import type { KaarigerOrder, KaarigerPayment, OrderRepair } from "@/lib/types";
import { isStandaloneRepair } from "@/lib/types";
import { formatDisplayDate } from "@/lib/csv";

/**
 * Simple Remaining + Kharcha:
 *
 *   Opening = old pending (part of Remaining)
 *   Bill create: Remaining += ADD, Remaining −= week kharcha budget
 *   Kharcha box = budget − carryIn − paid (signed; negative = overpay)
 *   Pay only hits the Kharcha box — never Total Remaining
 *   Carry (paid − effective budget) folds into next week's box only
 */

export function orderMaal(order: KaarigerOrder): number {
  if (order.productsTotal != null && order.productsTotal > 0) return order.productsTotal;
  return Math.max(0, order.originalDealAmount ?? order.totalDealAmount ?? 0);
}

export function orderMaterialDeductions(order: KaarigerOrder): number {
  if (order.materialDeductionsTotal != null) return Math.max(0, order.materialDeductionsTotal);
  return (order.materialDeductions || []).reduce((s, it) => s + (it.lineTotal || 0), 0);
}

export function orderRepairDeductions(order: KaarigerOrder): number {
  return Math.max(0, order.repairDeductionTotal || 0);
}

/** Full week's kharcha set on the bill (allotment cut from Remaining at create). */
export function orderWeekKharcha(order: KaarigerOrder): number {
  return Math.max(0, order.kharchaGiven || 0);
}

/**
 * Signed carry folded into this week's box at create (paid − budget from prior week).
 * Overpay → positive; underpay left → negative.
 */
export function orderKharchaCarryIn(order: KaarigerOrder): number {
  return order.kharchaCarryIn || 0;
}

/** Week kharcha still open on this bill after legacy fold-outs (budget − rolled). */
export function orderKharchaDue(order: KaarigerOrder): number {
  return Math.max(0, orderWeekKharcha(order) - Math.max(0, order.kharchaCarriedForward || 0));
}

/**
 * Signed Kharcha box: budget − carryIn − paid + adjustNet.
 * adjustNet: manual box increases (+) / decreases (−). Negative box = overpay.
 */
export function orderKharchaBalance(
  order: KaarigerOrder,
  paidOnOrder: number,
  adjustNet = 0
): number {
  return (
    orderKharchaDue(order) -
    orderKharchaCarryIn(order) -
    Math.max(0, paidOnOrder) +
    adjustNet
  );
}

/** Left to pay (never negative). Prefer orderKharchaBalance for display that allows overpay. */
export function orderKharchaUnpaid(
  order: KaarigerOrder,
  paidOnOrder: number,
  adjustNet = 0
): number {
  return Math.max(0, orderKharchaBalance(order, paidOnOrder, adjustNet));
}

/**
 * Carry into next week from this bill’s leftover AFTER payments.
 * Underpay LEFT → negative carryIn (grows next box).
 * Overpay / Extra → positive carryIn (shrinks next box).
 * Example: 10k left, pay 15k → Extra −5k; next 10k bill becomes 5k left.
 */
export function orderKharchaCarryOut(
  order: KaarigerOrder,
  paidOnOrder: number,
  adjustNet = 0
): number {
  return Math.round(-orderKharchaBalance(order, paidOnOrder, adjustNet) * 100) / 100;
}

/**
 * Carry the live bill should use right now: the previous bill’s current leftover,
 * not the amount frozen when this bill was created. Deleting or adding a payment
 * on the previous week changes this immediately.
 */
export function liveKharchaCarryIn(
  live: KaarigerOrder,
  previous: KaarigerOrder | null | undefined,
  paidOnPrevious: number,
  adjustNetOnPrevious = 0
): number {
  if (!previous) return live.kharchaCarryIn || 0;
  return orderKharchaCarryOut(previous, paidOnPrevious, adjustNetOnPrevious);
}

/** Signed manual kharcha-box adjustments per bill (increase LEFT +, decrease −). */
export function kharchaAdjustByOrderMap(
  payments: {
    orderId: string;
    amount?: number;
    adjustmentType?: string | null;
    adjustTarget?: string | null;
  }[]
): Map<string, number> {
  const map = new Map<string, number>();
  for (const p of payments) {
    const isKharchaAdj =
      p.adjustTarget === "kharcha" ||
      (Boolean(p.adjustmentType) &&
        p.orderId !== "__balance_adjust__" &&
        p.orderId !== "__opening__" &&
        p.orderId !== "__old_kharcha__" &&
        p.adjustTarget !== "remaining");
    if (!isKharchaAdj || !p.orderId) continue;
    const amt = Math.max(0, p.amount || 0);
    const delta = p.adjustmentType === "increase" ? amt : -amt;
    map.set(p.orderId, (map.get(p.orderId) || 0) + delta);
  }
  return map;
}

function isUsableKharchaBill(status?: string): boolean {
  return status !== "CANCELLED" && status !== "REJECTED";
}

/**
 * Rebuild carry for every bill from oldest → newest using each prior week’s
 * leftover AFTER its payments. Fixes bad snapshots like Nov getting Oct’s
 * full start box (₹75,750) instead of Oct’s left (₹11,445).
 */
export function resolveKharchaCarryInMap(
  orders: KaarigerOrder[],
  payments: {
    orderId: string;
    amount?: number;
    remarks?: string;
    adjustmentType?: string | null;
    adjustTarget?: string | null;
  }[]
): Map<string, number> {
  const paidMap = paidByOrderMap(payments);
  const adjustMap = kharchaAdjustByOrderMap(payments);
  const chron = [...orders]
    .filter((o) => isUsableKharchaBill(o.status))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const carry = new Map<string, number>();
  for (let i = 0; i < chron.length; i++) {
    const order = chron[i];
    if (i === 0) {
      carry.set(order.id, order.kharchaCarryIn || 0);
      continue;
    }
    const prev = chron[i - 1];
    const prevWithCarry = { ...prev, kharchaCarryIn: carry.get(prev.id) || 0 };
    carry.set(
      order.id,
      orderKharchaCarryOut(
        prevWithCarry,
        paidMap.get(prev.id) || 0,
        adjustMap.get(prev.id) || 0
      )
    );
  }
  return carry;
}

/** Bill payments that count against a week’s kharcha box (not opening/credit/old). */
export function isWeekKharchaPayment(p: {
  orderId: string;
  remarks?: string;
  adjustmentType?: string | null;
  adjustTarget?: string | null;
}): boolean {
  const remarks = (p.remarks || "").toLowerCase();
  if (
    p.orderId === "__opening__" ||
    p.orderId === "__old_kharcha__" ||
    p.orderId === "__balance_adjust__" ||
    p.adjustTarget === "kharcha" ||
    p.adjustTarget === "remaining" ||
    p.adjustmentType === "increase" ||
    p.adjustmentType === "decrease" ||
    remarks.includes("carried as credit") ||
    remarks.includes("credit carried") ||
    remarks.includes("opening balance") ||
    remarks.includes("old remaining") ||
    remarks.includes("old kharcha") ||
    remarks.includes("carried kharcha")
  ) {
    return false;
  }
  return Boolean(p.orderId);
}

/** Paid cash per order id for week-kharcha payments only. */
export function paidByOrderMap(
  payments: { orderId: string; amount?: number; remarks?: string }[]
): Map<string, number> {
  const map = new Map<string, number>();
  for (const p of payments) {
    if (!isWeekKharchaPayment(p)) continue;
    map.set(p.orderId, (map.get(p.orderId) || 0) + Math.max(0, p.amount || 0));
  }
  return map;
}

export function orderRawMaterialDeductions(order: KaarigerOrder): number {
  if (order.rawMaterialDeductionsTotal != null) return Math.max(0, order.rawMaterialDeductionsTotal);
  return (order.rawMaterialDeductions || []).reduce((s, it) => s + (it.totalAmount || 0), 0);
}

/**
 * ADD to running balance (before kharcha cash given).
 * Week kharcha is subtracted separately at bill create.
 */
export function orderAddBalance(order: KaarigerOrder): number {
  if (order.addBalance != null && Number.isFinite(order.addBalance)) {
    return order.addBalance;
  }
  return (
    orderMaal(order) -
    orderMaterialDeductions(order) -
    orderRawMaterialDeductions(order) -
    orderRepairDeductions(order)
  );
}

/** Closing snapshot before storing: opening + ADD − week kharcha given. */
export function orderClosingAfterKharcha(openingBalance: number, order: KaarigerOrder): number {
  return (openingBalance ?? 0) + orderAddBalance(order) - orderWeekKharcha(order);
}

/**
 * Live Total Remaining:
 *   stored openingBalance (already net of week kharcha at create)
 *   − credit − standalone repairs
 * Pay does not change this. Unpaid week kharcha is NOT added back.
 * Can be negative when week kharcha exceeds ADD.
 */
export function totalRemainingAmount(opts: {
  openingBalance: number;
  /** @deprecated Ignored — Pay no longer reduces Remaining via unpaid. Kept for call-site compat. */
  weekKharchaUnpaid?: number;
  creditBalance?: number;
  standaloneRepairTotal?: number;
}): number {
  return (
    (opts.openingBalance ?? 0) -
    Math.max(0, opts.creditBalance || 0) -
    Math.max(0, opts.standaloneRepairTotal || 0)
  );
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/**
 * Saturday-start week-of-month from a timestamp.
 * Example: Sat 4 Oct 2025 → { label: "October 1st week", key: "2025-10-W1" }
 */
export function weekLabelFromDate(ms: number): { label: string; key: string } {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) {
    return { label: "Week bill", key: "unknown" };
  }
  const year = d.getFullYear();
  const month = d.getMonth();
  const day = d.getDate();
  const dow = d.getDay();
  const daysSinceSaturday = (dow + 1) % 7;
  const saturdayDate = day - daysSinceSaturday;
  const weekNum = Math.max(1, Math.ceil(Math.max(1, saturdayDate) / 7));
  const monthName = MONTHS[month];
  return {
    label: `${monthName} ${ordinal(weekNum)} week`,
    key: `${year}-${String(month + 1).padStart(2, "0")}-W${weekNum}`,
  };
}

export function orderWeekMeta(order: Pick<KaarigerOrder, "weekLabel" | "weekKey" | "createdAt">): {
  label: string;
  key: string;
} {
  const derived = weekLabelFromDate(order.createdAt || Date.now());
  return {
    label: (order.weekLabel || "").trim() || derived.label,
    key: (order.weekKey || "").trim() || derived.key,
  };
}

export type HisaabLedgerKind =
  | "opening"
  | "credit"
  | "old_kharcha"
  | "bill_add"
  | "week_kharcha"
  | "kharcha_fold"
  | "payment"
  | "repair";

export type HisaabLedgerLine = {
  id: string;
  kind: HisaabLedgerKind;
  title: string;
  subtitle?: string;
  deltaRemaining: number;
  deltaKharcha: number;
  remainingAfter: number;
  /** Signed — can be negative after overpay. */
  kharchaAfter: number;
  at: number;
  /** Full cash paid on this Pay. */
  paidTotal?: number;
  /** Extra parked as credit on this Pay (legacy). */
  creditAdded?: number;
};

function paymentSortKey(p: KaarigerPayment): number {
  if (p.createdAt && p.createdAt > 0) return p.createdAt;
  const date = (p.date || "").trim();
  const time = (p.time || "00:00").trim();
  const parsed = Date.parse(`${date}T${time.length === 5 ? time : "00:00"}:00`);
  return Number.isFinite(parsed) ? parsed : 0;
}

function payIsCredit(p: { orderId: string; remarks?: string }) {
  const remarks = (p.remarks || "").toLowerCase();
  return (
    p.remarks === "Extra kharcha — carried as credit" ||
    remarks.includes("carried as credit") ||
    remarks.includes("credit carried")
  );
}

function payIsOldKharcha(p: { orderId: string; remarks?: string }) {
  if (payIsCredit(p)) return false;
  const remarks = (p.remarks || "").toLowerCase();
  return (
    p.orderId === "__old_kharcha__" ||
    remarks.includes("old kharcha") ||
    remarks.includes("carried kharcha")
  );
}

function payIsOpening(p: { orderId: string; remarks?: string }) {
  if (p.orderId === "__balance_adjust__") return false;
  if (payIsCredit(p) || payIsOldKharcha(p)) return false;
  const remarks = p.remarks || "";
  return (
    p.orderId === "__opening__" ||
    remarks === "Opening / old remaining payment" ||
    remarks === "Old remaining payment" ||
    remarks === "Opening balance payment" ||
    remarks.toLowerCase().includes("old remaining") ||
    remarks.toLowerCase().includes("opening balance")
  );
}

type RawEvent = {
  id: string;
  kind: HisaabLedgerKind;
  title: string;
  subtitle?: string;
  deltaRemaining: number;
  deltaKharcha: number;
  at: number;
  paidTotal?: number;
  creditAdded?: number;
};

/**
 * Oldest-first ledger with running Total Remaining + signed Kharcha box.
 *
 * Bill ADD +, week kharcha budget − Remaining once and fills the box (net of carryIn).
 * Pay lines: deltaRemaining = 0, deltaKharcha = −paid.
 */
function isApprovedRepair(r: OrderRepair) {
  return !r.status || r.status === "APPROVED";
}

export function buildHisaabLedger(opts: {
  orders: KaarigerOrder[];
  payments: KaarigerPayment[];
  openingBalance: number;
  oldKharcha?: number;
  creditBalance?: number;
  standaloneRepairTotal?: number;
  repairs?: OrderRepair[];
}): HisaabLedgerLine[] {
  const orders = [...opts.orders].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const payments = [...opts.payments].sort((a, b) => paymentSortKey(a) - paymentSortKey(b));
  const events: RawEvent[] = [];

  const openingPays = payments.filter(payIsOpening);
  const openingPaidTotal = openingPays.reduce((s, p) => s + Math.max(0, p.amount || 0), 0);

  const billNetTotal = orders.reduce(
    (s, o) => s + orderAddBalance(o) - orderWeekKharcha(o),
    0
  );
  // Credits settled into past bills are already baked into openingBalance (net).
  // Add them back so startOpening reconstruction matches gross bill history.
  const creditSettledOnBills = orders.reduce(
    (s, o) => s + Math.max(0, o.creditApplied || 0),
    0
  );
  // Legacy folds that were written into openingBalance under the old model.
  const foldTotal = orders.reduce((s, o) => s + Math.max(0, o.kharchaCarriedForward || 0), 0);

  const startOpening =
    (opts.openingBalance ?? 0) +
    openingPaidTotal -
    billNetTotal +
    creditSettledOnBills -
    foldTotal;

  const startAt =
    openingPays[0] != null
      ? paymentSortKey(openingPays[0]) - 1
      : orders[0]?.createdAt
        ? orders[0].createdAt - 1
        : Date.now() - 1;

  events.push({
    id: "opening",
    kind: "opening",
    title: "Opening balance",
    subtitle: undefined,
    deltaRemaining: startOpening,
    deltaKharcha: 0,
    at: startAt,
  });

  const oldK = Math.max(0, opts.oldKharcha || 0);
  if (oldK > 0) {
    events.push({
      id: "old_kharcha_balance",
      kind: "old_kharcha",
      title: "Old kharcha (on profile)",
      deltaRemaining: oldK,
      deltaKharcha: 0,
      at: startAt + 1,
    });
  }

  const approvedStandaloneRepairs = (opts.repairs || []).filter(
    (r) =>
      isStandaloneRepair(r.orderId) &&
      isApprovedRepair(r) &&
      !r.deferToNextBill
  );

  if (approvedStandaloneRepairs.length > 0) {
    approvedStandaloneRepairs.forEach((r, idx) => {
      events.push({
        id: `standalone_repair_${r.id}`,
        kind: "repair",
        title: `Repairing - ${r.productName || "Repairing"}`,
        subtitle: r.faultyQuantity > 0 ? `${r.faultyQuantity} × ₹${r.faultyPricePerPiece}` : undefined,
        deltaRemaining: -r.totalRepairCost,
        deltaKharcha: 0,
        at: startAt + 3 + idx * 0.01,
      });
    });
  } else {
    const repair = Math.max(0, opts.standaloneRepairTotal || 0);
    if (repair > 0) {
      events.push({
        id: "standalone_repair",
        kind: "repair",
        title: "Repairing (no bill)",
        deltaRemaining: -repair,
        deltaKharcha: 0,
        at: startAt + 3,
      });
    }
  }

  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    const week = orderWeekMeta(order);
    const add = orderAddBalance(order);
    const t = order.createdAt || startAt + 100 + i * 10;

    if (add !== 0) {
      const createdLabel = order.createdAt ? formatDisplayDate(order.createdAt) : "";
      const product = (order.productName || "").trim();
      const subtitle = [createdLabel, product].filter(Boolean).join(" · ") || undefined;
      events.push({
        id: `add-${order.id}`,
        kind: "bill_add",
        title: `Bill · ${week.label}`,
        subtitle,
        deltaRemaining: add,
        deltaKharcha: 0,
        at: t,
      });
    }

    const kharcha = orderWeekKharcha(order);
    const carryIn = orderKharchaCarryIn(order);
    if (kharcha > 0 || carryIn !== 0) {
      const boxStart = kharcha - carryIn;
      events.push({
        id: `kharcha-${order.id}`,
        kind: "week_kharcha",
        title: `${week.label} kharcha`,
        deltaRemaining: -kharcha,
        deltaKharcha: boxStart,
        at: t + 1,
      });
    }

    const settledCredit = Math.max(0, order.creditApplied || 0);
    if (settledCredit > 0) {
      events.push({
        id: `credit-${order.id}`,
        kind: "credit",
        title: `Credit on ${week.label}`,
        subtitle: "Settled into this bill",
        deltaRemaining: -settledCredit,
        deltaKharcha: 0,
        at: t + 1.5,
        creditAdded: settledCredit,
      });
    }

    const carried = Math.max(0, order.kharchaCarriedForward || 0);
    if (carried > 0) {
      const nextT = orders[i + 1]?.createdAt;
      const foldAt = nextT && nextT > t ? nextT - 1 : t + 2;
      events.push({
        id: `fold-${order.id}`,
        kind: "kharcha_fold",
        title: `${week.label} unused kharcha cleared (legacy)`,
        deltaRemaining: 0,
        deltaKharcha: -carried,
        at: foldAt,
      });
    }
  }

  type PayBucket = {
    id: string;
    payments: KaarigerPayment[];
    at: number;
    date: string;
    time: string;
  };
  const buckets = new Map<string, PayBucket>();
  for (const p of payments) {
    const batch = (p.payBatchId || "").trim();
    const key = batch
      ? `b:${batch}`
      : `t:${p.date}|${p.time}|${p.createdBy || ""}|${Math.floor((p.createdAt || 0) / 2000)}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.payments.push(p);
    } else {
      buckets.set(key, {
        id: key,
        payments: [p],
        at: paymentSortKey(p),
        date: p.date || "",
        time: p.time || "",
      });
    }
  }
  const paymentGroupsChrono = Array.from(buckets.values()).sort((a, b) => a.at - b.at);

  for (const g of paymentGroupsChrono) {
    let remCut = 0;
    let remAdjust = 0;
    let kharchaCut = 0;
    let creditAmt = 0;
    let paidTotal = 0;
    for (const p of g.payments) {
      const amount = Math.max(0, p.amount || 0);
      paidTotal += amount;
      if (p.orderId === "__balance_adjust__" || p.adjustTarget === "remaining") {
        remAdjust += p.adjustmentType === "increase" ? amount : -amount;
        continue;
      }
      if (p.adjustTarget === "kharcha" || (p.adjustmentType && p.orderId && p.orderId !== "__opening__" && p.orderId !== "__old_kharcha__")) {
        // Manual kharcha-box adjust — does not move Total Remaining.
        continue;
      }
      if (payIsCredit(p)) {
        creditAmt += amount;
        continue;
      }
      // Legacy opening / old-kharcha pays still reduced Remaining historically.
      if (payIsOpening(p) || payIsOldKharcha(p)) {
        remCut += amount;
        continue;
      }
      // Normal week Pay: Remaining unchanged; Kharcha box only.
      kharchaCut += amount;
    }

    if (paidTotal <= 0) continue;

    if (remCut <= 0 && kharchaCut <= 0 && creditAmt <= 0 && remAdjust !== 0) {
      events.push({
        id: `pay-batch-${g.id}`,
        kind: "payment",
        title: remAdjust > 0 ? "Balance increase" : "Balance decrease",
        subtitle: [g.date, g.time].filter(Boolean).join(" · "),
        deltaRemaining: remAdjust,
        deltaKharcha: 0,
        at: g.at,
        paidTotal,
      });
      continue;
    }

    if (remCut <= 0 && kharchaCut <= 0 && creditAmt > 0 && remAdjust === 0) {
      events.push({
        id: `pay-batch-${g.id}`,
        kind: "credit",
        title: "Credit (next bill)",
        subtitle: [g.date, g.time, `Extra paid ${Math.round(creditAmt).toLocaleString("en-IN")}`]
          .filter(Boolean)
          .join(" · "),
        deltaRemaining: 0,
        deltaKharcha: 0,
        at: g.at,
        paidTotal,
        creditAdded: creditAmt,
      });
      continue;
    }

    const subtitleParts = [g.date, g.time].filter(Boolean);
    if (kharchaCut > 0 && remCut <= 0) {
      subtitleParts.push(
        `Paid ₹${Math.round(paidTotal).toLocaleString("en-IN")} · Kharcha box only (Remaining unchanged)`
      );
    } else if (creditAmt > 0) {
      subtitleParts.push(
        `Paid ₹${Math.round(paidTotal).toLocaleString("en-IN")} · Credit ₹${Math.round(creditAmt).toLocaleString("en-IN")}`
      );
    }

    events.push({
      id: `pay-batch-${g.id}`,
      kind: "payment",
      title: remAdjust !== 0 ? "Paid / adjusted" : "Paid",
      subtitle: subtitleParts.join(" · "),
      deltaRemaining: -remCut + remAdjust,
      deltaKharcha: -kharchaCut,
      at: g.at,
      paidTotal,
      creditAdded: creditAmt > 0 ? creditAmt : undefined,
    });
  }

  events.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  let remaining = 0;
  let kharchaBox = 0;
  const lines: HisaabLedgerLine[] = [];
  for (const e of events) {
    remaining = remaining + e.deltaRemaining;
    kharchaBox = kharchaBox + e.deltaKharcha;
    lines.push({
      ...e,
      remainingAfter: remaining,
      kharchaAfter: kharchaBox,
    });
  }

  /**
   * Unsettled profile credit only (leftover after bills that already settled credit).
   * Settled credit appears per-bill above as "Credit on {week}".
   */
  const creditBal = Math.max(0, opts.creditBalance || 0);
  const creditApplied = Math.min(creditBal, Math.max(0, remaining));
  if (creditApplied > 0) {
    remaining -= creditApplied;
    const lastAt = lines.reduce((m, l) => Math.max(m, l.at), startAt);
    lines.push({
      id: "credit_balance",
      kind: "credit",
      title: "Credit (not yet on a bill)",
      subtitle:
        creditBal > creditApplied
          ? `Of ₹${Math.round(creditBal).toLocaleString("en-IN")} · surplus ₹${Math.round(creditBal - creditApplied).toLocaleString("en-IN")}`
          : "Will settle on next bill create",
      deltaRemaining: -creditApplied,
      deltaKharcha: 0,
      at: lastAt + 1,
      remainingAfter: remaining,
      kharchaAfter: kharchaBox,
      creditAdded: creditBal,
    });
  }

  // Keep last Remaining in sync with the header formula (float / reconstruction drift).
  const liveRemaining = totalRemainingAmount({
    openingBalance: (opts.openingBalance ?? 0) + Math.max(0, opts.oldKharcha || 0),
    creditBalance: creditBal,
    standaloneRepairTotal: opts.standaloneRepairTotal,
  });
  if (
    lines.length > 0 &&
    Math.abs(lines[lines.length - 1].remainingAfter - liveRemaining) > 0.5
  ) {
    lines[lines.length - 1] = {
      ...lines[lines.length - 1],
      remainingAfter: liveRemaining,
    };
  }

  return lines;
}

/**
 * Gross opening before any opening payments (for Hisaab "was the opening" copy).
 */
export function grossOpeningBeforePays(opts: {
  orders: KaarigerOrder[];
  payments: KaarigerPayment[];
  openingBalance: number;
}): number {
  const openingPays = opts.payments.filter(payIsOpening);
  const openingPaidTotal = openingPays.reduce((s, p) => s + Math.max(0, p.amount || 0), 0);
  const billNetTotal = opts.orders.reduce(
    (s, o) => s + orderAddBalance(o) - orderWeekKharcha(o),
    0
  );
  const creditSettledOnBills = opts.orders.reduce(
    (s, o) => s + Math.max(0, o.creditApplied || 0),
    0
  );
  const foldTotal = opts.orders.reduce(
    (s, o) => s + Math.max(0, o.kharchaCarriedForward || 0),
    0
  );
  return (
    (opts.openingBalance ?? 0) +
    openingPaidTotal -
    billNetTotal +
    creditSettledOnBills -
    foldTotal
  );
}

/**
 * Inverse of grossOpeningBeforePays — when admin sets the starting opening to
 * `grossOpening`, write this value to `employees.openingBalance` (running fold).
 */
export function storedOpeningFromGross(opts: {
  orders: KaarigerOrder[];
  payments: KaarigerPayment[];
  grossOpening: number;
}): number {
  const openingPays = opts.payments.filter(payIsOpening);
  const openingPaidTotal = openingPays.reduce((s, p) => s + Math.max(0, p.amount || 0), 0);
  const billNetTotal = opts.orders.reduce(
    (s, o) => s + orderAddBalance(o) - orderWeekKharcha(o),
    0
  );
  const creditSettledOnBills = opts.orders.reduce(
    (s, o) => s + Math.max(0, o.creditApplied || 0),
    0
  );
  const foldTotal = opts.orders.reduce(
    (s, o) => s + Math.max(0, o.kharchaCarriedForward || 0),
    0
  );
  return (
    opts.grossOpening - openingPaidTotal + billNetTotal - creditSettledOnBills + foldTotal
  );
}
