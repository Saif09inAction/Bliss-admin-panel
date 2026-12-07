"use client";

import { useEffect, useMemo, useState } from "react";
import { collection, doc, getDocs, query, updateDoc, where } from "firebase/firestore";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  History,
  IndianRupee,
  MessageCircle,
  Package,
  Plus,
  Receipt,
  Scale,
  ShoppingBag,
  Trash2,
  Wallet,
  Wrench,
  X,
} from "lucide-react";
import { getDb } from "@/lib/firebase";
import { useAuth } from "@/lib/auth-context";
import {
  downloadCsvRows,
  formatClockTime,
  formatDisplayDate,
  formatDisplayTime,
  formatRupee,
  timeSortKey,
} from "@/lib/csv";
import { exportBillExcel } from "@/lib/bill-export";
import {
  adjustKaarigerKharcha,
  adjustKaarigerRemaining,
  isBalanceAdjustment,
  isCreditPayment,
  isKharchaAdjustment,
  isOldKharchaPayment,
  isOpeningPayment,
  isRemainingAdjustment,
  groupPayments,
  orderNetDeal,
  payKaarigerKharcha,
  paymentDisplayNote,
  paymentKind,
  paymentLabel,
} from "@/lib/kaariger-pay";
import {
  buildHisaabLedger,
  grossOpeningBeforePays,
  kharchaAdjustByOrderMap,
  liveKharchaCarryIn,
  orderKharchaBalance,
  orderWeekMeta,
  paidByOrderMap,
  totalRemainingAmount,
} from "@/lib/kaariger-hisaab";
import { deleteKaarigerPayments } from "@/lib/payment-delete";
import {
  attachApprovedRepairToLiveBill,
  detachRepairFromBill,
  foldStandaloneRepairsIntoLiveBill,
  pickLiveKaarigerBill,
  previousKaarigerBills,
  syncLiveKharchaCarryIn,
  syncOrderRepairAndRemaining,
} from "@/lib/kaariger-repair";
import { settleUnsettledCreditForAllKaarigers, settleUnsettledCreditIntoLiveBill } from "@/lib/settle-credit";
import { isPendingBillRepair, isRemainingStandaloneRepair, productLineLabel } from "@/lib/types";
import type {
  BalanceAdjustmentType,
  BalanceAdjustTarget,
  Employee,
  KaarigerOrder,
  KaarigerPayment,
  OrderMaterial,
  OrderProductLine,
  OrderRepair,
  RepairLineItem,
  RepairStatus,
} from "@/lib/types";
import PageToolbar from "@/components/admin/PageToolbar";
import SearchSelect from "@/components/admin/SearchSelect";
import BillWhatsAppModal from "@/components/BillWhatsAppModal";

const money = formatRupee;

function orderStatusBadge(status: string) {
  switch (status) {
    case "COMPLETED":
      return "badge badge-success";
    case "PENDING_APPROVAL":
      return "badge badge-warn";
    case "IN_PROGRESS":
    case "DELIVERED":
      return "badge badge-gold";
    case "CANCELLED":
      return "badge badge-danger";
    default:
      return "badge badge-neutral";
  }
}

function formatDate(ts: number) {
  return ts ? new Date(ts).toLocaleDateString("en-IN") : "—";
}

/** Short chip label for bill switcher — e.g. "5 Sep", "31 Oct". */
function shortBillDate(ts: number) {
  if (!ts) return "—";
  return new Date(ts).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function formatTime(ts: number) {
  return formatClockTime(ts);
}

/** Older repair docs without status were already deducted. */
function isApprovedRepair(r: OrderRepair) {
  return !r.status || r.status === "APPROVED";
}

export default function HisaabPage() {
  const { session } = useAuth();
  const [kaarigers, setKaarigers] = useState<Employee[]>([]);
  const [kaarigerId, setKaarigerId] = useState("");
  const [orders, setOrders] = useState<KaarigerOrder[]>([]);
  const [payments, setPayments] = useState<KaarigerPayment[]>([]);
  const [repairs, setRepairs] = useState<OrderRepair[]>([]);
  const [loading, setLoading] = useState(false);
  const [payOrderId, setPayOrderId] = useState<string | null>(null);
  /** Unified Pay (opening → bills → credit). When true, ignore payOrderId for allocation. */
  const [showUnifiedPay, setShowUnifiedPay] = useState(false);
  /** Where this Pay click should settle: week Kharcha box, or Total Remaining. */
  const [payTarget, setPayTarget] = useState<"kharcha" | "remaining">("kharcha");
  /** Hidden by default — Transactions button reveals the full payment history. */
  const [showTransactions, setShowTransactions] = useState(false);
  /** Click Total Remaining → opening / rolled kharcha / week kharcha breakdown. */
  const [showRemainingBreakdown, setShowRemainingBreakdown] = useState(false);
  /** Click Kharcha → payment lines with date & amount. */
  const [showKharchaBreakdown, setShowKharchaBreakdown] = useState(false);
  const [payForm, setPayForm] = useState({ amount: "", remarks: "" });
  const [paySaving, setPaySaving] = useState(false);
  const [payMsg, setPayMsg] = useState("");
  const [showAdjustBalance, setShowAdjustBalance] = useState(false);
  const [adjustForm, setAdjustForm] = useState<{
    target: BalanceAdjustTarget;
    type: BalanceAdjustmentType;
    amount: string;
    reason: string;
  }>({ target: "remaining", type: "increase", amount: "", reason: "" });
  const [adjustSaving, setAdjustSaving] = useState(false);
  const [adjustMsg, setAdjustMsg] = useState("");
  const [deletingPaymentId, setDeletingPaymentId] = useState<string | null>(null);
  const [historyOrderId, setHistoryOrderId] = useState("");
  const [attachingRepairId, setAttachingRepairId] = useState<string | null>(null);
  const [detachingRepairId, setDetachingRepairId] = useState<string | null>(null);

  async function attachPendingRepairToBill(repairId: string, orderId: string) {
    if (!kaarigerId) return;
    if (
      !confirm(
        "Add this repairing to the current bill? It will deduct from ADD and Total Remaining."
      )
    ) {
      return;
    }
    setAttachingRepairId(repairId);
    try {
      const live = orders.find((o) => o.id === orderId) || null;
      await attachApprovedRepairToLiveBill({
        repairId,
        kaarigerId,
        liveOrder: live,
      });
      await Promise.all([loadKaarigerData(kaarigerId), loadKaarigers()]);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to add repairing to bill.");
    } finally {
      setAttachingRepairId(null);
    }
  }

  async function removeRepairFromBill(repairId: string, orderId: string) {
    if (!kaarigerId) return;
    if (
      !confirm(
        "Remove this repairing from the bill? Deduction will be undone and it will show again under pending repairing."
      )
    ) {
      return;
    }
    setDetachingRepairId(repairId);
    try {
      await detachRepairFromBill({ repairId, orderId });
      await Promise.all([loadKaarigerData(kaarigerId), loadKaarigers()]);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to remove repairing from bill.");
    } finally {
      setDetachingRepairId(null);
    }
  }

  async function loadKaarigers(opts?: { settleCredits?: boolean }) {
    const snap = await getDocs(collection(getDb(), "employees"));
    const list = snap.docs
      .filter((d) => d.data().role === "KAARIGER")
      .map((d) => ({
        id: d.id,
        name: (d.data().name as string) || "",
        phone: (d.data().phone as string) || "",
        joiningDate: "",
        monthlySalary: 0,
        attendancePercentage: 0,
        role: "KAARIGER" as const,
        creditBalance: (d.data().creditBalance as number) || 0,
        openingBalance: (d.data().openingBalance as number) ?? 0,
        oldKharcha: (d.data().oldKharcha as number) || 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    setKaarigers(list);

    // One-shot: bake open credit into each kaariger's current live bill (RAZIULLAH, etc.).
    if (opts?.settleCredits) {
      const withCredit = list.filter((k) => (k.creditBalance || 0) > 0 && k.phone);
      if (withCredit.length > 0) {
        const settled = await settleUnsettledCreditForAllKaarigers(withCredit);
        if (settled > 0) {
          await loadKaarigers();
        }
      }
    }
  }

  useEffect(() => {
    void loadKaarigers({ settleCredits: true });
  }, []);

  async function loadKaarigerData(id: string) {
    if (!id) {
      setOrders([]);
      setPayments([]);
      setRepairs([]);
      return;
    }
    setLoading(true);
    try {
      const db = getDb();
      const [orderSnap, paySnap, repairSnap] = await Promise.all([
        getDocs(query(collection(db, "kaariger_orders"), where("kaarigerId", "==", id))),
        getDocs(query(collection(db, "kaariger_payments"), where("kaarigerId", "==", id))),
        getDocs(query(collection(db, "order_repairs"), where("kaarigerId", "==", id))),
      ]);

      let loadedOrders = orderSnap.docs
        .map((d) => {
          const data = d.data();
          return {
            id: (data.id as string) || d.id,
            kaarigerId: data.kaarigerId as string,
            kaarigerName: data.kaarigerName as string,
            productName: (data.productName as string) || "",
            targetQuantity: (data.targetQuantity as number) || 0,
            color: (data.color as string) || "",
            rawMaterials: (data.rawMaterials as OrderMaterial[]) || [],
            totalDealAmount: (data.totalDealAmount as number) || 0,
            pricePerPiece: data.pricePerPiece as number | undefined,
            pricingType: (data.pricingType as "OVERALL" | "PER_PIECE") || "OVERALL",
            status: (data.status as string) === "APPROVED" ? "COMPLETED" : ((data.status as string) || "ASSIGNED"),
            approvedQuantity: (data.approvedQuantity as number) || 0,
            createdBy: (data.createdBy as string) || "",
            createdAt: (data.createdAt as number) || 0,
            notes: data.notes as string | undefined,
            originalDealAmount: data.originalDealAmount as number | undefined,
            repairDeductionTotal: (data.repairDeductionTotal as number) || 0,
            products: (data.products as OrderProductLine[]) || [],
            productsTotal: data.productsTotal as number | undefined,
            materialDeductions: (data.materialDeductions as RepairLineItem[]) || [],
            materialDeductionsTotal: data.materialDeductionsTotal as number | undefined,
            rawMaterialDeductions: (data.rawMaterialDeductions as KaarigerOrder["rawMaterialDeductions"]) || [],
            rawMaterialDeductionsTotal: data.rawMaterialDeductionsTotal as number | undefined,
            kharchaGiven: data.kharchaGiven as number | undefined,
            kharchaCarriedForward: data.kharchaCarriedForward as number | undefined,
            kharchaCarryIn: data.kharchaCarryIn as number | undefined,
            weekLabel: data.weekLabel as string | undefined,
            weekKey: data.weekKey as string | undefined,
            openingAtCreation: data.openingAtCreation as number | undefined,
            addBalance: data.addBalance as number | undefined,
            closingAtCreation: data.closingAtCreation as number | undefined,
            creditApplied: data.creditApplied as number | undefined,
          } satisfies KaarigerOrder;
        })
        .sort((a, b) => b.createdAt - a.createdAt);

      const loadedPayments = paySnap.docs
        .map((d) => {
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
            createdAt: (data.createdAt as number) || 0,
            payBatchId: (data.payBatchId as string) || undefined,
            adjustmentType:
              data.adjustmentType === "increase" || data.adjustmentType === "decrease"
                ? data.adjustmentType
                : undefined,
            adjustTarget:
              data.adjustTarget === "kharcha" || data.adjustTarget === "remaining"
                ? data.adjustTarget
                : data.orderId === "__balance_adjust__"
                  ? "remaining"
                  : undefined,
          } satisfies KaarigerPayment;
        })
        // Newest first (createdAt when present, else date+time).
        .sort((a, b) => {
          const ac = a.createdAt || 0;
          const bc = b.createdAt || 0;
          if (ac !== bc) return bc - ac;
          return `${b.date} ${timeSortKey(b.time)}`.localeCompare(`${a.date} ${timeSortKey(a.time)}`);
        });
      setPayments(loadedPayments);

      let loadedRepairs = repairSnap.docs
        .map((d) => {
          const data = d.data();
          return {
            id: (data.id as string) || d.id,
            orderId: (data.orderId as string) || "",
            kaarigerId: (data.kaarigerId as string) || "",
            kaarigerName: (data.kaarigerName as string) || "",
            productName: (data.productName as string) || "",
            faultyQuantity: (data.faultyQuantity as number) || 0,
            faultyPricePerPiece: (data.faultyPricePerPiece as number) || 0,
            faultyTotal: (data.faultyTotal as number) || 0,
            items: ((data.items as RepairLineItem[]) || []).map((it) => ({
              type: it.type,
              label: it.label,
              quantity: Number(it.quantity) || 0,
              pricePerPiece: Number(it.pricePerPiece) || 0,
              lineTotal: Number(it.lineTotal) || 0,
            })),
            totalRepairCost: (data.totalRepairCost as number) || 0,
            originalDealAmount: (data.originalDealAmount as number) || 0,
            dealAfterThisRepair: (data.dealAfterThisRepair as number) || 0,
            notes: data.notes as string | undefined,
            createdBy: (data.createdBy as string) || "",
            createdAt: (data.createdAt as number) || 0,
            status: (["PENDING", "APPROVED", "REJECTED"].includes(data.status as string)
              ? (data.status as RepairStatus)
              : undefined),
            reviewedBy: data.reviewedBy as string | undefined,
            reviewedAt: data.reviewedAt as number | undefined,
            deferToNextBill: Boolean(data.deferToNextBill),
          } satisfies OrderRepair;
        })
        .sort((a, b) => b.createdAt - a.createdAt);

      const folded = await foldStandaloneRepairsIntoLiveBill({
        kaarigerId: id,
        orders: loadedOrders,
        repairs: loadedRepairs,
      });
      if (folded > 0) {
        const [orderSnap2, repairSnap2] = await Promise.all([
          getDocs(query(collection(db, "kaariger_orders"), where("kaarigerId", "==", id))),
          getDocs(query(collection(db, "order_repairs"), where("kaarigerId", "==", id))),
        ]);
        loadedOrders = orderSnap2.docs
          .map((d) => {
            const data = d.data();
            return {
              id: (data.id as string) || d.id,
              kaarigerId: data.kaarigerId as string,
              kaarigerName: data.kaarigerName as string,
              productName: (data.productName as string) || "",
              targetQuantity: (data.targetQuantity as number) || 0,
              color: (data.color as string) || "",
              rawMaterials: (data.rawMaterials as OrderMaterial[]) || [],
              totalDealAmount: (data.totalDealAmount as number) || 0,
              pricePerPiece: data.pricePerPiece as number | undefined,
              pricingType: (data.pricingType as "OVERALL" | "PER_PIECE") || "OVERALL",
              status: (data.status as string) === "APPROVED" ? "COMPLETED" : ((data.status as string) || "ASSIGNED"),
              approvedQuantity: (data.approvedQuantity as number) || 0,
              createdBy: (data.createdBy as string) || "",
              createdAt: (data.createdAt as number) || 0,
              notes: data.notes as string | undefined,
              originalDealAmount: data.originalDealAmount as number | undefined,
              repairDeductionTotal: (data.repairDeductionTotal as number) || 0,
              products: (data.products as OrderProductLine[]) || [],
              productsTotal: data.productsTotal as number | undefined,
              materialDeductions: (data.materialDeductions as RepairLineItem[]) || [],
              materialDeductionsTotal: data.materialDeductionsTotal as number | undefined,
              rawMaterialDeductions: (data.rawMaterialDeductions as KaarigerOrder["rawMaterialDeductions"]) || [],
              rawMaterialDeductionsTotal: data.rawMaterialDeductionsTotal as number | undefined,
              kharchaGiven: data.kharchaGiven as number | undefined,
              kharchaCarriedForward: data.kharchaCarriedForward as number | undefined,
              kharchaCarryIn: data.kharchaCarryIn as number | undefined,
              weekLabel: data.weekLabel as string | undefined,
              weekKey: data.weekKey as string | undefined,
              openingAtCreation: data.openingAtCreation as number | undefined,
              addBalance: data.addBalance as number | undefined,
              closingAtCreation: data.closingAtCreation as number | undefined,
            creditApplied: data.creditApplied as number | undefined,
            } satisfies KaarigerOrder;
          })
          .sort((a, b) => b.createdAt - a.createdAt);
        const reloadedRepairs = repairSnap2.docs
          .map((d) => {
            const data = d.data();
            return {
              id: (data.id as string) || d.id,
              orderId: (data.orderId as string) || "",
              kaarigerId: (data.kaarigerId as string) || "",
              kaarigerName: (data.kaarigerName as string) || "",
              productName: (data.productName as string) || "",
              faultyQuantity: (data.faultyQuantity as number) || 0,
              faultyPricePerPiece: (data.faultyPricePerPiece as number) || 0,
              faultyTotal: (data.faultyTotal as number) || 0,
              items: ((data.items as RepairLineItem[]) || []).map((it) => ({
                type: it.type,
                label: it.label,
                quantity: Number(it.quantity) || 0,
                pricePerPiece: Number(it.pricePerPiece) || 0,
                lineTotal: Number(it.lineTotal) || 0,
              })),
              totalRepairCost: (data.totalRepairCost as number) || 0,
              originalDealAmount: (data.originalDealAmount as number) || 0,
              dealAfterThisRepair: (data.dealAfterThisRepair as number) || 0,
              notes: data.notes as string | undefined,
              createdBy: (data.createdBy as string) || "",
              createdAt: (data.createdAt as number) || 0,
              status: (["PENDING", "APPROVED", "REJECTED"].includes(data.status as string)
                ? (data.status as RepairStatus)
                : undefined),
              reviewedBy: data.reviewedBy as string | undefined,
              reviewedAt: data.reviewedAt as number | undefined,
              deferToNextBill: Boolean(data.deferToNextBill),
            } satisfies OrderRepair;
          })
          .sort((a, b) => b.createdAt - a.createdAt);
        loadedRepairs = reloadedRepairs;
        await loadKaarigers();
      }

      // Heal floored closing (ADD − kharcha was clamped to 0) so Remaining can go negative.
      const liveBill = pickLiveKaarigerBill(loadedOrders);
      if (liveBill) {
        await syncOrderRepairAndRemaining(liveBill.id);
        const orderSnapHeal = await getDocs(
          query(collection(db, "kaariger_orders"), where("kaarigerId", "==", id))
        );
        loadedOrders = orderSnapHeal.docs.map((d) => {
          const data = d.data();
          return {
            id: (data.id as string) || d.id,
            kaarigerId: data.kaarigerId as string,
            kaarigerName: data.kaarigerName as string,
            productName: (data.productName as string) || "",
            targetQuantity: (data.targetQuantity as number) || 0,
            color: (data.color as string) || "",
            rawMaterials: (data.rawMaterials as OrderMaterial[]) || [],
            totalDealAmount: (data.totalDealAmount as number) || 0,
            pricePerPiece: data.pricePerPiece as number | undefined,
            pricingType: (data.pricingType as "OVERALL" | "PER_PIECE") || "OVERALL",
            status:
              (data.status as string) === "APPROVED"
                ? "COMPLETED"
                : ((data.status as string) || "ASSIGNED"),
            approvedQuantity: (data.approvedQuantity as number) || 0,
            createdBy: (data.createdBy as string) || "",
            createdAt: (data.createdAt as number) || 0,
            notes: data.notes as string | undefined,
            originalDealAmount: data.originalDealAmount as number | undefined,
            repairDeductionTotal: (data.repairDeductionTotal as number) || 0,
            products: (data.products as OrderProductLine[]) || [],
            productsTotal: data.productsTotal as number | undefined,
            materialDeductions: (data.materialDeductions as RepairLineItem[]) || [],
            materialDeductionsTotal: data.materialDeductionsTotal as number | undefined,
            rawMaterialDeductions: (data.rawMaterialDeductions as KaarigerOrder["rawMaterialDeductions"]) || [],
            rawMaterialDeductionsTotal: data.rawMaterialDeductionsTotal as number | undefined,
            kharchaGiven: data.kharchaGiven as number | undefined,
            kharchaCarriedForward: data.kharchaCarriedForward as number | undefined,
            kharchaCarryIn: data.kharchaCarryIn as number | undefined,
            weekLabel: data.weekLabel as string | undefined,
            weekKey: data.weekKey as string | undefined,
            openingAtCreation: data.openingAtCreation as number | undefined,
            addBalance: data.addBalance as number | undefined,
            closingAtCreation: data.closingAtCreation as number | undefined,
            creditApplied: data.creditApplied as number | undefined,
          } satisfies KaarigerOrder;
        }).sort((a, b) => b.createdAt - a.createdAt);
        await loadKaarigers();
      }

      setOrders(loadedOrders);

      // creditBalance must only come from real credit/advance pays — never invent
      // credit from (week kharcha paid − ADD). That wrongly cut Remaining when
      // overpaying the Kharcha box (extra stays on the box / next-week carry only).
      const explicitCredit = loadedPayments
        .filter(isCreditPayment)
        .reduce((s, p) => s + Math.max(0, p.amount || 0), 0);
      let creditNow = Math.max(
        0,
        kaarigers.find((k) => k.phone === id)?.creditBalance || 0
      );
      if (creditNow > explicitCredit + 0.5) {
        creditNow = explicitCredit;
        await updateDoc(doc(db, "employees", id), { creditBalance: explicitCredit });
        setKaarigers((prev) =>
          prev.map((k) => (k.phone === id ? { ...k, creditBalance: explicitCredit } : k))
        );
      }

      // Bake any open credit into the current live bill (RAZIULLAH / test credit / etc.).
      const settled = await settleUnsettledCreditIntoLiveBill({
        kaarigerId: id,
        creditBalance: creditNow,
        orders: loadedOrders,
      });
      if (settled.applied > 0) {
        const orderSnapSettled = await getDocs(
          query(collection(db, "kaariger_orders"), where("kaarigerId", "==", id))
        );
        loadedOrders = orderSnapSettled.docs
          .map((d) => {
            const data = d.data();
            return {
              id: (data.id as string) || d.id,
              kaarigerId: data.kaarigerId as string,
              kaarigerName: data.kaarigerName as string,
              productName: (data.productName as string) || "",
              targetQuantity: (data.targetQuantity as number) || 0,
              color: (data.color as string) || "",
              rawMaterials: (data.rawMaterials as OrderMaterial[]) || [],
              totalDealAmount: (data.totalDealAmount as number) || 0,
              pricePerPiece: data.pricePerPiece as number | undefined,
              pricingType: (data.pricingType as "OVERALL" | "PER_PIECE") || "OVERALL",
              status:
                (data.status as string) === "APPROVED"
                  ? "COMPLETED"
                  : ((data.status as string) || "ASSIGNED"),
              approvedQuantity: (data.approvedQuantity as number) || 0,
              createdBy: (data.createdBy as string) || "",
              createdAt: (data.createdAt as number) || 0,
              notes: data.notes as string | undefined,
              originalDealAmount: data.originalDealAmount as number | undefined,
              repairDeductionTotal: (data.repairDeductionTotal as number) || 0,
              products: (data.products as OrderProductLine[]) || [],
              productsTotal: data.productsTotal as number | undefined,
              materialDeductions: (data.materialDeductions as RepairLineItem[]) || [],
              materialDeductionsTotal: data.materialDeductionsTotal as number | undefined,
              rawMaterialDeductions: (data.rawMaterialDeductions as KaarigerOrder["rawMaterialDeductions"]) || [],
              rawMaterialDeductionsTotal: data.rawMaterialDeductionsTotal as number | undefined,
              kharchaGiven: data.kharchaGiven as number | undefined,
              kharchaCarriedForward: data.kharchaCarriedForward as number | undefined,
              kharchaCarryIn: data.kharchaCarryIn as number | undefined,
              weekLabel: data.weekLabel as string | undefined,
              weekKey: data.weekKey as string | undefined,
              openingAtCreation: data.openingAtCreation as number | undefined,
              addBalance: data.addBalance as number | undefined,
              closingAtCreation: data.closingAtCreation as number | undefined,
              creditApplied: data.creditApplied as number | undefined,
            } satisfies KaarigerOrder;
          })
          .sort((a, b) => b.createdAt - a.createdAt);
        setOrders(loadedOrders);
        await loadKaarigers();
      }

      setRepairs(loadedRepairs);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadKaarigerData(kaarigerId);
    setHistoryOrderId("");
    setShowTransactions(false);
    setShowAdjustBalance(false);
    setAdjustForm({ target: "remaining", type: "increase", amount: "", reason: "" });
    setAdjustMsg("");
  }, [kaarigerId]);

  async function handleDeleteKaarigerPayment(items: KaarigerPayment[], label: string) {
    if (!kaarigerId || items.length === 0) return;
    const total = items.reduce((s, p) => s + (p.amount || 0), 0);
    const confirmMsg =
      items.length > 1
        ? `Delete payment of ${money(total)} (${items.length} lines)? Opening, kharcha and credit balances will be restored.`
        : `Delete payment of ${money(total)} (${label})? Balances will be restored.`;
    if (!confirm(confirmMsg)) return;

    setDeletingPaymentId(items[0]?.id || "batch");
    setPayMsg("");
    try {
      await deleteKaarigerPayments(kaarigerId, items);
      await syncLiveKharchaCarryIn(orders, payments.filter((p) => !items.some((d) => d.id === p.id)));
      await Promise.all([loadKaarigerData(kaarigerId), loadKaarigers()]);
      setPayMsg(`Deleted payment of ${money(total)}.`);
    } catch (err) {
      setPayMsg(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setDeletingPaymentId(null);
    }
  }

  async function submitPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!session || !kaarigerId) return;
    const amount = Number(payForm.amount) || 0;
    if (amount <= 0) return;

    setPaySaving(true);
    setPayMsg("");
    try {
      const k = kaarigers.find((x) => x.phone === kaarigerId);
      if (!k) throw new Error("Kaariger not found.");

      // Always allocate: old kharcha → week kharcha → opening → credit.
      const standaloneRepairs = repairs
        .filter((r) => isRemainingStandaloneRepair(r))
        .reduce((s, r) => s + (r.totalRepairCost || 0), 0);
      const result = await payKaarigerKharcha({
        kaarigerId,
        amount,
        remarks: payForm.remarks.trim() || undefined,
        createdBy: session.name,
        openingBalance: k.openingBalance ?? 0,
        creditBalance: k.creditBalance || 0,
        oldKharcha: k.oldKharcha || 0,
        orders,
        payments,
        standaloneRepairTotal: standaloneRepairs,
        preferTarget: payTarget,
      });
      setPayMsg(result.message);
      setPayForm({ amount: "", remarks: "" });
      setShowUnifiedPay(false);
      setPayOrderId(null);
      await Promise.all([loadKaarigerData(kaarigerId), loadKaarigers()]);
    } catch (err) {
      setPayMsg(err instanceof Error ? err.message : "Failed to record kharcha.");
    } finally {
      setPaySaving(false);
    }
  }

  async function submitBalanceAdjustment(e: React.FormEvent) {
    e.preventDefault();
    if (!session || !kaarigerId || adjustSaving) return;
    const amount = Number(adjustForm.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      setAdjustMsg("Enter an amount greater than 0.");
      return;
    }
    if (!adjustForm.reason.trim()) {
      setAdjustMsg("Reason is required.");
      return;
    }

    setAdjustSaving(true);
    setAdjustMsg("");
    try {
      if (adjustForm.target === "kharcha") {
        const live = pickLiveKaarigerBill(orders);
        if (!live) throw new Error("No live week bill to adjust.");
        const result = await adjustKaarigerKharcha({
          kaarigerId,
          liveOrderId: live.id,
          type: adjustForm.type,
          amount,
          reason: adjustForm.reason,
          createdBy: session.name,
          orders,
          payments,
        });
        setPayMsg(result.message);
      } else {
        const result = await adjustKaarigerRemaining({
          kaarigerId,
          type: adjustForm.type,
          amount,
          reason: adjustForm.reason,
          createdBy: session.name,
        });
        setPayMsg(result.message);
      }
      setAdjustForm({ target: "remaining", type: "increase", amount: "", reason: "" });
      setShowAdjustBalance(false);
      setShowTransactions(true);
      await Promise.all([loadKaarigerData(kaarigerId), loadKaarigers()]);
    } catch (err) {
      setAdjustMsg(err instanceof Error ? err.message : "Adjustment failed.");
    } finally {
      setAdjustSaving(false);
    }
  }

  const kaarigerOptions = kaarigers.map((k) => ({ id: k.phone, label: k.name, sublabel: k.phone }));
  const selectedKaariger = kaarigers.find((k) => k.phone === kaarigerId);

  /** Same filter as resolveKharchaCarryInMap — week box pays only, never opening/credit/old. */
  const orderPaidMap = useMemo(() => paidByOrderMap(payments), [payments]);
  const orderAdjustMap = useMemo(() => kharchaAdjustByOrderMap(payments), [payments]);

  // Newest bill stays on the main hisaab. Older bills move to
  // "See previous hisaab" only after a newer bill is created.
  const liveOrder = useMemo(() => pickLiveKaarigerBill(orders), [orders]);
  const completedOrders = useMemo(() => previousKaarigerBills(orders), [orders]);

  /** Live box carry = previous bill LEFT after its payments (not a full-history rewrite). */
  const liveCarryIn = useMemo(() => {
    if (!liveOrder) return 0;
    const previous = completedOrders[0];
    return liveKharchaCarryIn(
      liveOrder,
      previous,
      orderPaidMap.get(previous?.id || "") || 0,
      orderAdjustMap.get(previous?.id || "") || 0
    );
  }, [liveOrder, completedOrders, orderPaidMap, orderAdjustMap]);

  // Persist live carry only — leave older settled weeks untouched.
  useEffect(() => {
    if (loading || !liveOrder || !kaarigerId) return;
    let cancelled = false;
    void syncLiveKharchaCarryIn(orders, payments)
      .then((next) => {
        if (cancelled || next == null) return;
        setOrders((list) =>
          list.map((o) =>
            o.id === liveOrder.id &&
            Math.round((o.kharchaCarryIn || 0) * 100) !== Math.round(next * 100)
              ? { ...o, kharchaCarryIn: next }
              : o
          )
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only after load for this kaariger
  }, [loading, kaarigerId, liveOrder?.id]);

  const activeOrders = useMemo(() => {
    if (!liveOrder) return [];
    return [{ ...liveOrder, kharchaCarryIn: liveCarryIn }];
  }, [liveOrder, liveCarryIn]);

  useEffect(() => {
    if (!liveOrder || liveOrder.status !== "COMPLETED") return;
    void updateDoc(doc(getDb(), "kaariger_orders", liveOrder.id), { status: "ASSIGNED" });
  }, [liveOrder?.id, liveOrder?.status]);

  const activeTotals = useMemo(() => {
    const weekKharcha = activeOrders.reduce((s, o) => s + Math.max(0, o.kharchaGiven || 0), 0);
    const paidCash = activeOrders.reduce((s, o) => s + (orderPaidMap.get(o.id) || 0), 0);
    /** Prior-week overpay folded into this box — show as already Paid so 10k − 1k = 9k left. */
    const priorOverpayApplied = activeOrders.reduce(
      (s, o) => s + Math.max(0, o.kharchaCarryIn || 0),
      0
    );
    /** Prior-week underpay left — grows this week’s box (not shown as Paid). */
    const priorLeftAdded = activeOrders.reduce(
      (s, o) => s + Math.max(0, -(o.kharchaCarryIn || 0)),
      0
    );
    const balance = activeOrders.reduce(
      (s, o) =>
        s +
        orderKharchaBalance(
          o,
          orderPaidMap.get(o.id) || 0,
          orderAdjustMap.get(o.id) || 0
        ),
      0
    );
    return {
      deal: weekKharcha,
      paidCash,
      priorOverpayApplied,
      priorLeftAdded,
      /** Cash pays + prior overpay applied against this week’s budget. */
      paid: paidCash + priorOverpayApplied,
      balance,
    };
  }, [activeOrders, orderPaidMap, orderAdjustMap]);

  // Opening (old pending + bill closings) − credit − repairs = Total Remaining.
  // Can be negative when kharcha / pays exceed ADD. Do not floor at 0.
  const openingBal = selectedKaariger?.openingBalance ?? 0;
  const oldKharchaBal = Math.max(0, selectedKaariger?.oldKharcha || 0);
  const creditBal = Math.max(0, selectedKaariger?.creditBalance || 0);
  const standaloneRepairs = useMemo(
    () => repairs.filter((r) => isRemainingStandaloneRepair(r)),
    [repairs]
  );
  const pendingBillRepairs = useMemo(
    () => repairs.filter((r) => isPendingBillRepair(r)),
    [repairs]
  );
  const standaloneRepairTotal = useMemo(
    () => standaloneRepairs.reduce((s, r) => s + (r.totalRepairCost || 0), 0),
    [standaloneRepairs]
  );
  /** Legacy oldKharcha still on profile until next Saturday bill folds it into Remaining. */
  const runningBalance = openingBal + oldKharchaBal;
  const kharchaBox = activeTotals.balance;
  const kharchaRemaining = kharchaBox;
  const weekKharchaBudget = activeTotals.deal;
  const weekKharchaPaid = activeTotals.paid;
  const weekKharchaPaidCash = activeTotals.paidCash;
  const priorOverpayApplied = activeTotals.priorOverpayApplied;
  const priorLeftAdded = activeTotals.priorLeftAdded;
  /** This week's transfer payments (line-wise for Kharcha breakdown). Oldest first like the sheet. */
  const weekKharchaPayments = useMemo(() => {
    const activeIds = new Set(activeOrders.map((o) => o.id));
    return payments
      .filter((p) => {
        if (isCreditPayment(p) || isOpeningPayment(p) || isOldKharchaPayment(p)) return false;
        return activeIds.has(p.orderId);
      })
      .sort((a, b) =>
        `${a.date} ${timeSortKey(a.time)}`.localeCompare(`${b.date} ${timeSortKey(b.time)}`)
      );
  }, [payments, activeOrders]);
  const oldKharchaPayments = useMemo(
    () =>
      payments
        .filter(isOldKharchaPayment)
        .sort((a, b) =>
          `${a.date} ${timeSortKey(a.time)}`.localeCompare(`${b.date} ${timeSortKey(b.time)}`)
        ),
    [payments]
  );
  const totalRemaining = totalRemainingAmount({
    openingBalance: runningBalance,
    creditBalance: creditBal,
    standaloneRepairTotal,
  });
  const surplusCredit = Math.max(0, creditBal - Math.max(0, runningBalance - standaloneRepairTotal));
  const creditAppliedToRemaining = Math.min(
    creditBal,
    Math.max(0, runningBalance - standaloneRepairTotal)
  );
  const openingPayments = useMemo(
    () =>
      payments
        .filter(isOpeningPayment)
        .sort((a, b) => `${b.date} ${timeSortKey(b.time)}`.localeCompare(`${a.date} ${timeSortKey(a.time)}`)),
    [payments]
  );
  const openingPaidTotal = openingPayments.reduce((s, p) => s + p.amount, 0);
  /** Gross opening before opening payments (not openingBal + all pays after bills). */
  const originalOpening = useMemo(
    () =>
      grossOpeningBeforePays({
        orders,
        payments,
        openingBalance: openingBal,
      }),
    [orders, payments, openingBal]
  );

  const orderNameById = useMemo(
    () => new Map(orders.map((o) => [o.id, o.productName || "Bill"])),
    [orders]
  );

  /** Every kharcha row for this kaariger — opening, bills, credit — newest first. */
  const allTransactions = useMemo(
    () =>
      [...payments]
        .sort((a, b) => {
          const ac = a.createdAt || 0;
          const bc = b.createdAt || 0;
          if (ac !== bc) return bc - ac;
          return `${b.date} ${timeSortKey(b.time)}`.localeCompare(`${a.date} ${timeSortKey(a.time)}`);
        })
        .map((p) => ({
          payment: p,
          kind: paymentKind(p),
          label: paymentLabel(p, orderNameById),
        })),
    [payments, orderNameById]
  );
  /** One card per Pay click (splits like 10k kharcha + 10k opening stay together). */
  const paymentGroups = useMemo(() => groupPayments(payments), [payments]);
  const transactionsTotal = allTransactions
    .filter((t) => t.kind !== "adjustment")
    .reduce((s, t) => s + t.payment.amount, 0);
  const billPaidTotal = allTransactions
    .filter((t) => t.kind === "bill")
    .reduce((s, t) => s + t.payment.amount, 0);
  const creditPaidTotal = allTransactions
    .filter((t) => t.kind === "credit")
    .reduce((s, t) => s + t.payment.amount, 0);
  const adjustmentIncreaseTotal = allTransactions
    .filter((t) => t.kind === "adjustment" && t.payment.adjustmentType === "increase")
    .reduce((s, t) => s + t.payment.amount, 0);
  const adjustmentDecreaseTotal = allTransactions
    .filter((t) => t.kind === "adjustment" && t.payment.adjustmentType === "decrease")
    .reduce((s, t) => s + t.payment.amount, 0);
  const adjustAmountPreview = Math.round((Number(adjustForm.amount) || 0) * 100) / 100;
  const adjustPreviewCurrent =
    adjustForm.target === "kharcha" ? kharchaRemaining : totalRemaining;
  const adjustPreviewAfter =
    adjustForm.type === "increase"
      ? adjustPreviewCurrent + Math.max(0, adjustAmountPreview)
      : adjustPreviewCurrent - Math.max(0, adjustAmountPreview);

  const previousHisaabOptions = completedOrders.map((o) => {
    const week = orderWeekMeta(o);
    return {
      id: o.id,
      label: `${week.label}${o.productName ? ` · ${o.productName}` : ""}`,
      sublabel: `${formatDate(o.createdAt)} · ADD ${money(orderNetDeal(o))}`,
    };
  });

  const historyOrder = completedOrders.find((o) => o.id === historyOrderId) || null;
  /** Oldest → newest for date chips / arrow switcher inside previous-bill modal. */
  const historyBillsChron = useMemo(
    () => [...completedOrders].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)),
    [completedOrders]
  );
  const historyChronIndex = historyOrder
    ? historyBillsChron.findIndex((o) => o.id === historyOrder.id)
    : -1;
  const historyOlderId =
    historyChronIndex > 0 ? historyBillsChron[historyChronIndex - 1]?.id || "" : "";
  const historyNewerId =
    historyChronIndex >= 0 && historyChronIndex < historyBillsChron.length - 1
      ? historyBillsChron[historyChronIndex + 1]?.id || ""
      : "";

  const ledgerLines = useMemo(
    () =>
      buildHisaabLedger({
        orders,
        payments,
        openingBalance: openingBal,
        oldKharcha: oldKharchaBal,
        creditBalance: creditBal,
        standaloneRepairTotal,
        repairs,
      }),
    [orders, payments, openingBal, oldKharchaBal, creditBal, standaloneRepairTotal, repairs]
  );

  /** Remaining breakdown: only lines that move Total Remaining (no kharcha-only Pays). */
  const remainingLedgerLines = useMemo(
    () =>
      ledgerLines.filter((line) => {
        if (line.kind === "payment" || line.kind === "credit") {
          return line.deltaRemaining !== 0;
        }
        if (line.kind === "kharcha_fold") return false;
        return true;
      }),
    [ledgerLines]
  );

  function exportStatement() {
    if (!selectedKaariger) return;
    const rows: string[][] = [];
    rows.push([`Hisaab Statement — ${selectedKaariger.name}`]);
    rows.push([`Phone: ${selectedKaariger.phone}`]);
    rows.push([`Generated: ${new Date().toLocaleString("en-IN")}`]);
    if (runningBalance > 0 || creditBal > 0 || Math.abs(kharchaBox) > 0) {
      rows.push([
        `Remaining balance (opening + bills − credit): ${money(totalRemaining)}`,
      ]);
      if (originalOpening > 0) {
        rows.push(
          openingPaidTotal > 0
            ? [
                `  Opening balance: ${money(originalOpening)} − ${money(openingPaidTotal)} = ${money(openingBal)}`,
              ]
            : [`  Opening balance: ${money(openingBal)}`]
        );
      }
      if (kharchaBox !== 0) rows.push([`  Kharcha box: ${money(kharchaBox)}`]);
      if (creditBal > 0) {
        rows.push([`  Credit applied to remaining: ${money(creditAppliedToRemaining)}`]);
      }
      if (surplusCredit > 0) {
        rows.push([`Credit left for next bill: ${money(surplusCredit)}`]);
      }
    }
    rows.push([]);

    rows.push(["ORDERS"]);
    rows.push(["Product", "Status", "Date", "Deal", "Paid", "Balance"]);
    let allDeal = 0;
    let allPaid = 0;
    orders.forEach((o) => {
      const weekKharcha = Math.max(0, o.kharchaGiven || 0);
      const paid = orderPaidMap.get(o.id) || 0;
      const balance = orderKharchaBalance(o, paid);
      allDeal += weekKharcha;
      allPaid += paid;
      rows.push([
        o.productName,
        o.status.replace(/_/g, " "),
        formatDate(o.createdAt),
        String(Math.round(weekKharcha)),
        String(Math.round(paid)),
        String(Math.round(balance)),
      ]);
    });
    rows.push(["", "", "TOTAL", String(Math.round(allDeal)), String(Math.round(allPaid)), String(Math.round(allDeal - allPaid))]);
    rows.push([]);

    if (payments.length > 0) {
      rows.push(["TRANSACTIONS"]);
      rows.push(["Date", "Time", "Type", "Direction", "Amount", "Remarks / Reason", "Created By"]);
      const names = new Map(orders.map((o) => [o.id, o.productName]));
      [...payments]
        .sort((a, b) => `${b.date} ${timeSortKey(b.time)}`.localeCompare(`${a.date} ${timeSortKey(a.time)}`))
        .forEach((p) => {
          const isAdj = isBalanceAdjustment(p);
          const adjScope = isKharchaAdjustment(p)
            ? "kharcha"
            : isRemainingAdjustment(p)
              ? "remaining"
              : "remaining";
          const direction = isAdj
            ? p.adjustmentType === "increase"
              ? `Increase ${adjScope}`
              : `Decrease ${adjScope}`
            : "Payment";
          const signedAmt = isAdj
            ? p.adjustmentType === "increase"
              ? Math.round(p.amount)
              : -Math.round(p.amount)
            : Math.round(p.amount);
          rows.push([
            p.date,
            formatDisplayTime(p.time),
            paymentLabel(p, names),
            direction,
            String(signedAmt),
            p.remarks || "",
            p.createdBy,
          ]);
        });
      const paidOnly = payments.filter((p) => !isBalanceAdjustment(p));
      rows.push([
        "",
        "",
        "TOTAL PAID",
        "",
        String(Math.round(paidOnly.reduce((s, p) => s + p.amount, 0))),
        "",
        "",
      ]);
      rows.push([]);
    }

    if (repairs.length > 0) {
      rows.push(["REPAIRING DEDUCTIONS"]);
      rows.push(["Date", "Time", "Order", "Faulty Qty", "Price/pc", "Amount", "Created By", "Notes"]);
      const orderNameById = new Map(orders.map((o) => [o.id, o.productName]));
      const approvedRepairs = repairs.filter(isApprovedRepair);
      [...approvedRepairs]
        .sort((a, b) => a.createdAt - b.createdAt)
        .forEach((r) => {
          rows.push([
            formatDate(r.createdAt),
            formatTime(r.createdAt),
            orderNameById.get(r.orderId) || "—",
            String(r.faultyQuantity),
            String(r.faultyPricePerPiece),
            String(Math.round(r.totalRepairCost)),
            r.createdBy,
            r.notes || "",
          ]);
        });
      rows.push(["", "", "", "", "TOTAL", String(Math.round(approvedRepairs.reduce((s, r) => s + r.totalRepairCost, 0))), "", ""]);
      rows.push([]);
    }

    const materialMap = new Map<string, { label: string; qty: number; amount: number }>();
    orders.forEach((o) => {
      (o.materialDeductions || []).forEach((it) => {
        const key = it.label.trim().toLowerCase();
        const existing = materialMap.get(key) || { label: it.label, qty: 0, amount: 0 };
        existing.qty += it.quantity;
        existing.amount += it.lineTotal;
        materialMap.set(key, existing);
      });
    });
    if (materialMap.size > 0) {
      rows.push(["MATERIAL / RUNNER / FITTING / ASTAR BREAKDOWN"]);
      rows.push(["Item", "Total Qty", "Total Amount"]);
      const items = Array.from(materialMap.values()).sort((a, b) => b.amount - a.amount);
      items.forEach((it) => rows.push([it.label, String(it.qty), String(Math.round(it.amount))]));
      rows.push(["TOTAL", "", String(Math.round(items.reduce((s, it) => s + it.amount, 0)))]);
    }

    const safeName = selectedKaariger.name.replace(/[^a-z0-9]+/gi, "_").toLowerCase();
    downloadCsvRows(`hisaab_${safeName || "kaariger"}.csv`, rows);
  }

  return (
    <div className="space-y-5">
      <PageToolbar
        title="Hisaab"
        actions={
          <button
            type="button"
            className="btn btn-secondary"
            onClick={exportStatement}
            disabled={!kaarigerId}
            title={!kaarigerId ? "Select a kaariger first" : "Export this kaariger's full statement"}
          >
            <Download className="h-4 w-4" />
            Export Excel
          </button>
        }
      >
</PageToolbar>

      <div className="card grid gap-5 sm:grid-cols-2">
        <div>
          <label className="label">Select kaariger</label>
          <SearchSelect
            value={kaarigerId}
            onSelect={setKaarigerId}
            options={kaarigerOptions}
            placeholder="Search or select a kaariger…"
            emptyText="No kaarigers found"
          />
        </div>
        <div>
          <label className="label">
            <span className="inline-flex items-center gap-1.5">
              <History className="h-3.5 w-3.5" />
              See previous hisaab
            </span>
          </label>
          <SearchSelect
            value={historyOrderId}
            onSelect={setHistoryOrderId}
            options={previousHisaabOptions}
            placeholder={!kaarigerId ? "Select a kaariger first…" : "Search a previous bill…"}
            emptyText="No previous bills yet"
            disabled={!kaarigerId || previousHisaabOptions.length === 0}
          />
        </div>
      </div>

      {!kaarigerId ? (
        <div className="surface flex flex-col items-center py-16 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-jade-soft text-jade-deep">
            <Receipt size={22} />
          </div>
          <p className="mt-3 font-semibold">Select a kaariger</p>
        </div>
      ) : loading ? (
        <div className="surface py-14 text-center text-sm text-[var(--text-muted)]">Loading hisaab…</div>
      ) : (
        <div className="space-y-5">
          <div className="surface flex flex-wrap items-center gap-3 p-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-jade-soft text-jade-deep">
              <Wallet size={20} />
            </div>
            <div className="min-w-0 flex-1">
              <p className="font-display text-lg font-bold">{selectedKaariger?.name}</p>
              <p className="text-sm text-[var(--text-muted)]">
                {selectedKaariger?.phone} · live bill
                {completedOrders.length > 0 ? ` · ${completedOrders.length} previous` : ""}
              </p>
            </div>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
              <div className="flex flex-col gap-1.5 rounded-xl bg-[rgba(232,168,56,0.15)] px-3 py-2 sm:min-w-[9.5rem]">
                <button
                  type="button"
                  onClick={() => setShowRemainingBreakdown(true)}
                  className="text-left transition hover:opacity-90 sm:text-right"
                  title="See how total remaining is calculated"
                >
                  <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
                    Total remaining
                  </p>
                  <p className="font-display text-base font-bold text-amber-900">
                    {money(totalRemaining)}
                  </p>
                </button>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm w-full justify-center !bg-white/70"
                    title="Pay against Total Remaining"
                    disabled={totalRemaining <= 0 && surplusCredit <= 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPayTarget("remaining");
                      setShowUnifiedPay(true);
                      setPayOrderId(null);
                      setPayForm({ amount: "", remarks: "" });
                      setPayMsg("");
                    }}
                  >
                    <IndianRupee className="h-3.5 w-3.5" />
                    Pay
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm w-full justify-center !bg-white/70"
                    title="Increase or decrease Total Remaining"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowAdjustBalance(true);
                      setAdjustForm({
                        target: "remaining",
                        type: "increase",
                        amount: "",
                        reason: "",
                      });
                      setAdjustMsg("");
                    }}
                  >
                    <Scale className="h-3.5 w-3.5" />
                    Adjust
                  </button>
                </div>
              </div>
              <div className="flex flex-col gap-1.5 rounded-xl bg-jade-soft px-3 py-2 sm:min-w-[9.5rem]">
                <button
                  type="button"
                  onClick={() => setShowKharchaBreakdown(true)}
                  className="text-left transition hover:opacity-90 sm:text-right"
                  title="See kharcha payments line by line"
                >
                  <p className="text-[10px] font-bold uppercase tracking-wider text-jade-deep">
                    Kharcha box
                  </p>
                  <p className="font-display text-base font-bold text-jade-deep">
                    {money(kharchaRemaining)}
                  </p>
                  {kharchaRemaining < 0 && (
                    <p className="text-[10px] text-jade-deep/80">Extra</p>
                  )}
                </button>
                <div className="grid grid-cols-2 gap-1.5">
                  {weekKharchaBudget > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm w-full justify-center !bg-white/70"
                      title="Pay against Kharcha box"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPayTarget("kharcha");
                        setShowUnifiedPay(true);
                        setPayOrderId(null);
                        setPayForm({ amount: "", remarks: "" });
                        setPayMsg("");
                      }}
                    >
                      <IndianRupee className="h-3.5 w-3.5" />
                      Pay
                    </button>
                  )}
                  {liveOrder && (
                    <button
                      type="button"
                      className={`btn btn-secondary btn-sm w-full justify-center !bg-white/70 ${
                        weekKharchaBudget > 0 ? "" : "col-span-2"
                      }`}
                      title="Increase or decrease Kharcha box"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowAdjustBalance(true);
                        setAdjustForm({
                          target: "kharcha",
                          type: "increase",
                          amount: "",
                          reason: "",
                        });
                        setAdjustMsg("");
                      }}
                    >
                      <Scale className="h-3.5 w-3.5" />
                      Adjust
                    </button>
                  )}
                </div>
              </div>
              {totalRemaining <= 0 && surplusCredit > 0 && (
                <div className="rounded-xl bg-jade-soft px-3 py-2 text-right">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-jade-deep">
                    Credit (next bill)
                  </p>
                  <p className="font-display text-base font-bold text-jade-deep">
                    {money(surplusCredit)}
                  </p>
                </div>
              )}
              <button
                type="button"
                className={`btn whitespace-nowrap ${showTransactions ? "btn-primary" : "btn-secondary"}`}
                onClick={() => {
                  setShowTransactions((v) => {
                    const next = !v;
                    if (next) {
                      requestAnimationFrame(() => {
                        document.getElementById("hisaab-transactions")?.scrollIntoView({
                          behavior: "smooth",
                          block: "start",
                        });
                      });
                    }
                    return next;
                  });
                }}
              >
                <Receipt className="h-4 w-4" />
                {showTransactions ? "Hide transactions" : "Transactions"}
                {!showTransactions && allTransactions.length > 0
                  ? ` (${allTransactions.length})`
                  : ""}
              </button>
            </div>
          </div>

          {/* Shown only when admin clicks Transactions */}
          {showTransactions && (
            <div
              id="hisaab-transactions"
              className="surface space-y-3 border-2 border-jade/25 p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-jade-deep">
                    <Receipt className="h-4 w-4" />
                    All transactions
                  </p>
                  <p className="mt-1 text-sm text-[var(--text-muted)]">
                    Every payment and balance adjustment for this kaariger. Delete to undo mistaken entries.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowTransactions(false)}
                >
                  Close
                </button>
              </div>

              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    Total paid
                  </p>
                  <p className="font-display text-lg font-bold text-jade-deep">
                    {money(transactionsTotal)}
                  </p>
                </div>
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    Opening
                  </p>
                  <p className="font-display text-lg font-bold">{money(openingPaidTotal)}</p>
                </div>
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    Bills
                  </p>
                  <p className="font-display text-lg font-bold">{money(billPaidTotal)}</p>
                </div>
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    Credit / advance
                  </p>
                  <p className="font-display text-lg font-bold">{money(creditPaidTotal)}</p>
                </div>
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    Adjustments
                  </p>
                  <p className="font-display text-lg font-bold">
                    <span className="text-jade-deep">+{money(adjustmentIncreaseTotal)}</span>
                    <span className="mx-1 text-[var(--text-muted)]">/</span>
                    <span className="text-danger">−{money(adjustmentDecreaseTotal)}</span>
                  </p>
                </div>
              </div>

              {paymentGroups.length === 0 ? (
                <p className="rounded-xl border border-dashed border-[var(--border)] px-3 py-8 text-center text-sm text-[var(--text-muted)]">
                  No payments yet.
                </p>
              ) : (
                <div className="space-y-0 divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-[var(--border)]">
                  {paymentGroups.map((g) => {
                    const creditPart = g.payments
                      .filter((p) => paymentKind(p) === "credit")
                      .reduce((s, p) => s + p.amount, 0);
                    const isAdjustGroup = g.payments.every((p) => isBalanceAdjustment(p));
                    const isKharchaAdjGroup =
                      isAdjustGroup && g.payments.every((p) => isKharchaAdjustment(p));
                    const adjustIncrease = g.payments
                      .filter((p) => isBalanceAdjustment(p) && p.adjustmentType === "increase")
                      .reduce((s, p) => s + p.amount, 0);
                    const adjustDecrease = g.payments
                      .filter((p) => isBalanceAdjustment(p) && p.adjustmentType === "decrease")
                      .reduce((s, p) => s + p.amount, 0);
                    const isDeleting = g.payments.some((p) => deletingPaymentId === p.id);
                    const notes = Array.from(
                      new Set(
                        g.payments.map((p) => paymentDisplayNote(p)).filter(Boolean)
                      )
                    );
                    const adjustNoun = isKharchaAdjGroup ? "kharcha" : "remaining";
                    const title = isAdjustGroup
                      ? adjustIncrease > 0 && adjustDecrease === 0
                        ? `Increased ${adjustNoun} ${money(adjustIncrease)}`
                        : adjustDecrease > 0 && adjustIncrease === 0
                          ? `Decreased ${adjustNoun} ${money(adjustDecrease)}`
                          : `${isKharchaAdjGroup ? "Kharcha" : "Balance"} adjusted ${money(g.total)}`
                      : `Paid ${money(g.total)}`;
                    const signedLabel = isAdjustGroup
                      ? adjustIncrease > 0 && adjustDecrease === 0
                        ? `+${money(adjustIncrease)}`
                        : adjustDecrease > 0 && adjustIncrease === 0
                          ? `−${money(adjustDecrease)}`
                          : money(adjustIncrease - adjustDecrease)
                      : `−${money(g.total)}`;
                    const signedClass = isAdjustGroup
                      ? adjustIncrease > 0 && adjustDecrease === 0
                        ? "text-jade-deep"
                        : "text-danger"
                      : "text-danger";
                    return (
                      <div key={g.id} className="flex items-start justify-between gap-3 p-3 text-sm">
                        <div className="min-w-0">
                          <p className="font-semibold">{title}</p>
                          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                            {formatDisplayDate(g.date)} · {formatDisplayTime(g.time)}
                            {g.createdBy ? ` · by ${g.createdBy}` : ""}
                          </p>
                          {notes.length > 0 && (
                            <p className="mt-1 text-xs text-[var(--text)]">
                              {isAdjustGroup ? "Reason" : "Note"}: {notes.join(" · ")}
                            </p>
                          )}
                          {g.payments.length > 1 && (
                            <div className="mt-1 space-y-0.5">
                              {g.payments.map((p) => {
                                const note = paymentDisplayNote(p);
                                return (
                                  <p key={p.id} className="text-xs text-[var(--text-muted)]">
                                    {paymentLabel(p, orderNameById)} · {money(p.amount)}
                                    {note ? ` · ${note}` : ""}
                                  </p>
                                );
                              })}
                            </div>
                          )}
                          {creditPart > 0 && (
                            <p className="mt-1 text-xs font-medium text-jade-deep">
                              Includes credit {money(creditPart)} for next bill
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-2">
                          <p className={`font-display text-lg font-bold ${signedClass}`}>
                            {signedLabel}
                          </p>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm text-danger"
                            disabled={isDeleting}
                            onClick={() =>
                              handleDeleteKaarigerPayment(
                                g.payments,
                                paymentLabel(g.payments[0], orderNameById)
                              )
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            {isDeleting ? "…" : "Delete"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  <div className="flex items-center justify-between bg-jade-soft/50 px-3 py-2.5 text-sm">
                    <span className="font-bold text-jade-deep">
                      All pays ({paymentGroups.length})
                    </span>
                    <span className="font-display font-bold text-jade-deep">
                      {money(transactionsTotal)}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          

          {showRemainingBreakdown && (
            <>
              <div
                className="fixed inset-0 z-50 bg-black/40"
                onClick={() => setShowRemainingBreakdown(false)}
              />
              <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                <div
                  className="surface !overflow-y-auto max-h-[90vh] w-full max-w-lg space-y-4 p-5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-display text-lg font-bold">Remaining breakdown</h3>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost shrink-0 p-2"
                      onClick={() => setShowRemainingBreakdown(false)}
                      aria-label="Close"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="rounded-xl bg-amber-50 px-3 py-2">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
                      Total remaining
                    </p>
                    <p className="font-display text-lg font-bold text-amber-900">
                      {money(totalRemaining)}
                    </p>
                  </div>

                  {remainingLedgerLines.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-[var(--border-strong)] px-3 py-6 text-center text-sm text-[var(--text-muted)]">
                      No Remaining lines yet.
                    </p>
                  ) : (
                    <div className="overflow-hidden rounded-xl border border-[var(--border)]">
                      {remainingLedgerLines.map((line, idx) => {
                        const delta = line.deltaRemaining;
                        const isWeekKharcha = line.kind === "week_kharcha";
                        const showPayAmount =
                          line.kind === "payment" && (line.paidTotal || 0) > 0
                            ? Math.max(0, line.paidTotal || 0)
                            : null;
                        const deltaLabel = isWeekKharcha
                          ? delta < 0
                            ? `−${money(Math.abs(delta))}`
                            : "Kharcha"
                          : showPayAmount != null
                            ? `−${money(showPayAmount)}`
                            : delta === 0
                              ? "—"
                              : delta > 0
                                ? `+${money(delta)}`
                                : `−${money(Math.abs(delta))}`;
                        return (
                          <div
                            key={line.id}
                            className={`border-b border-[var(--border)] px-3 py-2.5 last:border-b-0 ${
                              idx % 2 === 0 ? "bg-white" : "bg-[var(--surface-mist)]"
                            }`}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-sm font-semibold">{line.title}</p>
                                {line.subtitle && (
                                  <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                                    {line.subtitle}
                                  </p>
                                )}
                              </div>
                              <div className="shrink-0 text-right">
                                <p
                                  className={`text-sm font-bold ${
                                    isWeekKharcha || showPayAmount != null || delta < 0
                                      ? "text-danger"
                                      : delta > 0
                                        ? "text-jade-deep"
                                        : "text-[var(--text-muted)]"
                                  }`}
                                >
                                  {deltaLabel}
                                </p>
                                <p className="mt-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-800">
                                  Remaining {money(line.remainingAfter)}
                                </p>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <div className="flex items-center justify-between gap-3 bg-amber-50 px-3 py-3 text-sm">
                        <p className="font-bold text-amber-900">Total remaining</p>
                        <p className="font-display text-lg font-bold text-amber-900">
                          {money(totalRemaining)}
                        </p>
                      </div>
                    </div>
                  )}

 
                </div>
              </div>
            </>
          )}

          {showKharchaBreakdown && (
            <>
              <div
                className="fixed inset-0 z-50 bg-black/40"
                onClick={() => setShowKharchaBreakdown(false)}
              />
              <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                <div
                  className="surface !overflow-y-auto max-h-[90vh] w-full max-w-md space-y-4 p-5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-display text-lg font-bold">Kharcha records</h3>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost shrink-0 p-2"
                      onClick={() => setShowKharchaBreakdown(false)}
                      aria-label="Close"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  <button
                    type="button"
                    className="btn btn-primary w-full justify-center"
                    onClick={() => {
                      setPayTarget(weekKharchaBudget > 0 ? "kharcha" : "remaining");
                      setShowKharchaBreakdown(false);
                      setShowUnifiedPay(true);
                      setPayOrderId(null);
                      setPayForm({ amount: "", remarks: "" });
                      setPayMsg("");
                    }}
                  >
                    <Plus className="h-4 w-4" />
                    Add kharcha
                  </button>

                  <div className="overflow-hidden rounded-2xl border border-jade/25 bg-jade-soft/20">
                    <div className="grid grid-cols-3 gap-px bg-jade/10">
                      <div className="bg-white px-3 py-3 text-center">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                          Total kharcha
                        </p>
                        <p className="mt-1 font-display text-lg font-bold text-jade-deep">
                          {money(weekKharchaBudget)}
                        </p>
                      </div>
                      <div className="bg-white px-3 py-3 text-center">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                          Paid
                        </p>
                        <p className="mt-1 font-display text-lg font-bold text-jade-deep">
                          {money(weekKharchaPaid)}
                        </p>
                      </div>
                      <div className="bg-white px-3 py-3 text-center">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                          {kharchaRemaining < 0 ? "Extra" : "Left"}
                        </p>
                        <p className="mt-1 font-display text-lg font-bold text-amber-900">
                          {money(kharchaRemaining)}
                        </p>
                      </div>
                    </div>
                    <p className="border-t border-jade/15 px-3 py-2 text-center text-[11px] text-[var(--text-muted)]">
                      {money(weekKharchaBudget)}
                      {priorLeftAdded > 0 ? ` + ${money(priorLeftAdded)} prior left` : ""}
                      {priorOverpayApplied > 0
                        ? ` − ${money(priorOverpayApplied)} prior overpay`
                        : ""}
                      {" − "}
                      {money(weekKharchaPaidCash)} paid = {money(kharchaRemaining)}{" "}
                      {kharchaRemaining < 0 ? "extra" : "left"}
                    </p>
                  </div>

                  <div>
                    <p className="mb-2 text-xs font-bold uppercase tracking-wider text-jade-deep">
                      Payments against this kharcha
                    </p>
                    {weekKharchaPayments.length === 0 &&
                    oldKharchaPayments.length === 0 &&
                    priorOverpayApplied <= 0 &&
                    priorLeftAdded <= 0 ? (
                      <p className="rounded-xl border border-dashed border-[var(--border)] px-3 py-4 text-center text-sm text-[var(--text-muted)]">
                        No payments yet.
                      </p>
                    ) : (
                      <div className="overflow-hidden rounded-xl border border-[var(--border)]">
                        {priorOverpayApplied > 0 && (
                          <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3 py-2.5 text-sm">
                            <div className="min-w-0">
                              <p className="font-medium">Prior overpay (from last week)</p>
 
                            </div>
                            <span className="shrink-0 font-bold text-jade-deep">
                              Paid {money(priorOverpayApplied)}
                            </span>
                          </div>
                        )}
                        {priorLeftAdded > 0 && (
                          <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3 py-2.5 text-sm">
                            <div className="min-w-0">
                              <p className="font-medium">Prior left unpaid</p>
 
                            </div>
                            <span className="shrink-0 font-bold text-amber-900">
                              +{money(priorLeftAdded)}
                            </span>
                          </div>
                        )}
                        {oldKharchaPayments.map((p) => (
                          <div
                            key={p.id}
                            className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3 py-2.5 text-sm last:border-b-0"
                          >
                            <div className="min-w-0">
                              <p className="font-medium">
                                {formatDisplayDate(p.date)}
                                {p.time ? ` · ${formatDisplayTime(p.time)}` : ""}
                              </p>
                              <p className="text-[11px] text-[var(--text-muted)]">Old kharcha</p>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <span className="font-bold text-jade-deep">
                                Paid {money(p.amount)}
                              </span>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm p-2 text-danger"
                                disabled={deletingPaymentId === p.id}
                                onClick={() => handleDeleteKaarigerPayment([p], "Old kharcha")}
                                aria-label="Delete payment"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                        {weekKharchaPayments.map((p) => (
                          <div
                            key={p.id}
                            className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3 py-2.5 text-sm last:border-b-0"
                          >
                            <div className="min-w-0">
                              <p className="font-medium">
                                {formatDisplayDate(p.date)}
                                {p.time ? ` · ${formatDisplayTime(p.time)}` : ""}
                              </p>
                              <p className="text-[11px] text-[var(--text-muted)]">
                                {orderNameById.get(p.orderId) || "Week kharcha"}
                                {p.createdBy ? ` · by ${p.createdBy}` : ""}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <span className="font-bold text-jade-deep">
                                Paid {money(p.amount)}
                              </span>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm p-2 text-danger"
                                disabled={deletingPaymentId === p.id}
                                onClick={() =>
                                  handleDeleteKaarigerPayment(
                                    [p],
                                    orderNameById.get(p.orderId) || "Week kharcha"
                                  )
                                }
                                aria-label="Delete payment"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                        <div className="flex items-center justify-between bg-jade-soft/50 px-3 py-2.5 text-sm">
                          <span className="font-bold text-jade-deep">
                            Total paid on kharcha
                            {priorOverpayApplied > 0 && weekKharchaPaidCash > 0
                              ? ` (${money(priorOverpayApplied)} prior + ${money(weekKharchaPaidCash)} cash)`
                              : ""}
                          </span>
                          <span className="font-bold text-jade-deep">{money(weekKharchaPaid)}</span>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl bg-amber-50 px-3 py-3">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
                      Total remaining
                    </p>
                    <p className="font-display text-xl font-bold text-amber-900">
                      {money(totalRemaining)}
                    </p>
                  </div>
                </div>
              </div>
            </>
          )}

          {openingPaidTotal > 0 && (
            <div className="surface space-y-2 p-4 opacity-90">
              <p className="mb-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Legacy opening payments
              </p>
 
              <div className="space-y-0 divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-[var(--border)]">
                {openingPayments.map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-3 p-2.5 text-sm">
                    <div className="min-w-0">
                      <p className="font-medium">
                        {formatDisplayDate(p.date)} · {formatDisplayTime(p.time)}
                        {p.createdBy ? ` · by ${p.createdBy}` : ""}
                      </p>
                      <p className="text-xs text-[var(--text-muted)]">
                        {p.remarks || "Opening balance payment"}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <div className="text-right">
                        <p className="font-bold text-jade-deep">−{money(p.amount)}</p>
                        <p className="text-[10px] font-medium uppercase tracking-wide text-jade-deep/80">
                          Paid
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm p-2 text-danger"
                        disabled={deletingPaymentId === p.id}
                        onClick={() => handleDeleteKaarigerPayment([p], "Opening balance")}
                        aria-label="Delete payment"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
                <div className="flex items-center justify-between bg-[var(--surface-mist)] px-3 py-2 text-sm">
                  <span className="font-medium text-[var(--text-muted)]">
                    Opening pays {money(openingPaidTotal)}
                  </span>
                  <span className="font-bold text-amber-900">
                    Remaining {money(totalRemaining)}
                  </span>
                </div>
              </div>
            </div>
          )}

          {totalRemaining <= 0 && surplusCredit > 0 && (
            <div className="flex items-start gap-3 rounded-2xl border border-jade/30 bg-jade-soft/50 p-4">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-jade-soft text-jade-deep">
                <Wallet size={16} />
              </div>
              <p className="text-sm text-jade-deep">
                Credit <strong>{money(surplusCredit)}</strong>
              </p>
            </div>
          )}

          {activeOrders.length === 0 ? (
            <div className="surface py-10 text-center text-sm text-[var(--text-muted)]">
              {completedOrders.length > 0
                ? "No live bill. Previous bills are under \u201cSee previous hisaab\u201d."
                : totalRemaining > 0
                  ? "No active bills — remaining above is from opening balance on the profile."
                  : surplusCredit > 0
                    ? "Nothing pending. Credit will apply on the next bill."
                    : "No orders yet."}
            </div>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="stat-card">
                  <p className="stat-card-label">Week kharcha budget</p>
                  <p className="stat-card-value">{money(activeTotals.deal)}</p>
                </div>
                <div className="stat-card">
                  <p className="stat-card-label">Paid on kharcha</p>
                  <p className="stat-card-value text-jade-deep">{money(activeTotals.paid)}</p>
                  {activeTotals.priorOverpayApplied > 0 && (
                    <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                      Includes prior overpay {money(activeTotals.priorOverpayApplied)}
                    </p>
                  )}
                </div>
                <div className="stat-card">
                  <p className="stat-card-label">Kharcha box</p>
                  <p className="stat-card-value">{money(activeTotals.balance)}</p>
                  <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                    Remaining {money(totalRemaining)}
                    {originalOpening > 0 ? ` · starting opening ${money(originalOpening)}` : ""}
                    {activeTotals.balance < 0 ? " · extra paid" : ""}
                  </p>
                </div>
              </div>

              <div className="space-y-4">
                {activeOrders.map((o, idx) => (
                  <OrderDetailCard
                    key={o.id}
                    order={o}
                    isLiveBill
                    payments={payments}
                    repairs={repairs}
                    pendingRepairs={idx === 0 ? pendingBillRepairs : []}
                    attachingRepairId={attachingRepairId}
                    detachingRepairId={detachingRepairId}
                    onAttachPendingRepair={(repairId) =>
                      void attachPendingRepairToBill(repairId, o.id)
                    }
                    onDetachRepair={(repairId) => void removeRepairFromBill(repairId, o.id)}
                    openingBalance={openingBal}
                    oldKharcha={oldKharchaBal}
                    creditBalance={creditBal}
                    onPay={() => {
                      setPayTarget(
                        Math.max(0, o.kharchaGiven || 0) > 0 ? "kharcha" : "remaining"
                      );
                      setShowUnifiedPay(true);
                      setPayOrderId(o.id);
                      setPayForm({ amount: "", remarks: "" });
                      setPayMsg("");
                    }}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {historyOrder && (
        <>
          <div className="fixed inset-0 z-40 bg-black/40" onClick={() => setHistoryOrderId("")} />
          <div className="fixed inset-0 z-40 flex items-center justify-center p-4">
            <div
              className="max-h-[88vh] w-full max-w-4xl overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-2 flex items-center gap-2">
                <button
                  type="button"
                  className="btn-icon !bg-white disabled:opacity-40"
                  disabled={!historyOlderId}
                  onClick={() => historyOlderId && setHistoryOrderId(historyOlderId)}
                  aria-label="Older bill"
                  title="Older bill"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <div className="min-w-0 flex-1 overflow-x-auto">
                  <div className="flex w-max items-center gap-1.5 px-0.5 py-0.5">
                    {historyBillsChron.map((o) => {
                      const active = o.id === historyOrder.id;
                      return (
                        <button
                          key={o.id}
                          type="button"
                          onClick={() => setHistoryOrderId(o.id)}
                          title={orderWeekMeta(o).label}
                          className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold transition ${
                            active
                              ? "bg-jade text-white shadow-sm"
                              : "bg-white text-[var(--text-muted)] ring-1 ring-[var(--border)] hover:bg-jade-soft/40 hover:text-jade-deep"
                          }`}
                        >
                          {shortBillDate(o.createdAt)}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-icon !bg-white disabled:opacity-40"
                  disabled={!historyNewerId}
                  onClick={() => historyNewerId && setHistoryOrderId(historyNewerId)}
                  aria-label="Newer bill"
                  title="Newer bill"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  className="btn-icon !bg-white"
                  onClick={() => setHistoryOrderId("")}
                  aria-label="Close"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <PreviousHisaabCard
                order={historyOrder}
                payments={payments}
                repairs={repairs}
              />
            </div>
          </div>
        </>
      )}

      {showAdjustBalance && (
        <>
          <div
            className="fixed inset-0 z-50 bg-black/40"
            onClick={() => {
              if (!adjustSaving) setShowAdjustBalance(false);
            }}
          />
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <form
              onSubmit={submitBalanceAdjustment}
              className="surface w-full max-w-sm space-y-4 p-5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-display text-lg font-bold">
                    {adjustForm.target === "kharcha" ? "Adjust Kharcha" : "Adjust Remaining"}
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    {adjustForm.target === "kharcha"
                      ? "Manual change to Kharcha box — kept in Transactions."
                      : "Manual change to Total Remaining — kept in Transactions."}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn-icon"
                  disabled={adjustSaving}
                  onClick={() => setShowAdjustBalance(false)}
                  aria-label="Close"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div
                className={`rounded-xl border border-[var(--border)] px-3 py-2.5 ${
                  adjustForm.target === "kharcha" ? "bg-jade-soft/50" : "bg-[var(--surface-mist)]"
                }`}
              >
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  {adjustForm.target === "kharcha" ? "Current kharcha box" : "Current remaining"}
                </p>
                <p
                  className={`font-display text-xl font-bold ${
                    adjustForm.target === "kharcha" ? "text-jade-deep" : "text-amber-900"
                  }`}
                >
                  {money(adjustPreviewCurrent)}
                </p>
              </div>

              <div>
                <label className="label">Adjustment type</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    className={`btn btn-sm justify-center ${
                      adjustForm.type === "increase" ? "btn-primary" : "btn-secondary"
                    }`}
                    disabled={adjustSaving}
                    onClick={() => setAdjustForm({ ...adjustForm, type: "increase" })}
                  >
                    Increase
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm justify-center ${
                      adjustForm.type === "decrease" ? "btn-primary" : "btn-secondary"
                    }`}
                    disabled={adjustSaving}
                    onClick={() => setAdjustForm({ ...adjustForm, type: "decrease" })}
                  >
                    Decrease
                  </button>
                </div>
              </div>

              <div>
                <label className="label">Amount (₹)</label>
                <input
                  className="input"
                  type="text"
                  inputMode="decimal"
                  value={adjustForm.amount}
                  disabled={adjustSaving}
                  onChange={(e) =>
                    setAdjustForm({
                      ...adjustForm,
                      amount: e.target.value.replace(/[^\d.]/g, ""),
                    })
                  }
                  placeholder="0"
                  required
                  autoFocus
                />
              </div>

              <div>
                <label className="label">Reason</label>
                <input
                  className="input"
                  type="text"
                  value={adjustForm.reason}
                  disabled={adjustSaving}
                  onChange={(e) => setAdjustForm({ ...adjustForm, reason: e.target.value })}
                  placeholder={
                    adjustForm.target === "kharcha"
                      ? "Why is kharcha box changing?"
                      : "Why is remaining changing?"
                  }
                  required
                />
              </div>

              {adjustAmountPreview > 0 && (
                <div className="rounded-xl border border-jade/25 bg-jade-soft/40 px-3 py-2.5 text-sm">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-jade-deep">
                    After confirmation
                  </p>
                  <p className="font-display text-lg font-bold text-jade-deep">
                    {money(adjustPreviewAfter)}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                    {money(adjustPreviewCurrent)}{" "}
                    {adjustForm.type === "increase" ? "+" : "−"} {money(adjustAmountPreview)}
                  </p>
                </div>
              )}

              {adjustMsg && (
                <p className="text-sm text-danger">{adjustMsg}</p>
              )}

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  className="btn btn-secondary flex-1"
                  disabled={adjustSaving}
                  onClick={() => setShowAdjustBalance(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary flex-1" disabled={adjustSaving}>
                  {adjustSaving ? "Saving…" : "Confirm"}
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {(showUnifiedPay || payOrderId) && (
        <>
          <div
            className="fixed inset-0 z-50 bg-black/40"
            onClick={() => {
              setShowUnifiedPay(false);
              setPayOrderId(null);
            }}
          />
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <form
              onSubmit={submitPayment}
              className="surface w-full max-w-sm space-y-4 p-5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-display text-lg font-bold">
                    {payTarget === "remaining" ? "Pay Remaining" : "Pay Kharcha"}
                  </h3>
                  {(payTarget === "remaining" ? totalRemaining > 0 : weekKharchaBudget > 0 || Math.abs(kharchaRemaining) > 0) && (
                    <p className="text-xs text-[var(--text-muted)]">
                      {payTarget === "remaining"
                        ? `Now ${money(totalRemaining)}`
                        : `Box ${money(kharchaRemaining)}`}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => {
                    setShowUnifiedPay(false);
                    setPayOrderId(null);
                  }}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div>
                <label className="label">Amount (₹) *</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  step="any"
                  inputMode="decimal"
                  autoFocus
                  value={payForm.amount}
                  onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })}
                  placeholder="e.g. 500 or 125.5"
                  required
                />
              </div>
              <div>
                <label className="label">Remarks (optional)</label>
                <input
                  className="input"
                  value={payForm.remarks}
                  onChange={(e) => setPayForm({ ...payForm, remarks: e.target.value })}
                  placeholder="Optional note"
                />
              </div>
              {payMsg && (
                <p className="rounded-xl bg-jade-soft px-3 py-2 text-sm text-jade-deep">{payMsg}</p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn btn-secondary flex-1"
                  onClick={() => {
                    setShowUnifiedPay(false);
                    setPayOrderId(null);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary flex-1" disabled={paySaving}>
                  <Plus className="h-4 w-4" />
                  {paySaving ? "Saving…" : payTarget === "remaining" ? "Pay Remaining" : "Add Kharcha"}
                </button>
              </div>
            </form>
          </div>
        </>
      )}
    </div>
  );
}

function CalcRow({
  label,
  hint,
  value,
  emphasize,
  muted,
}: {
  label: string;
  hint?: string;
  value: string;
  emphasize?: boolean;
  muted?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-3 py-2.5 text-sm last:border-b-0">
      <div className="min-w-0">
        <p className={`font-medium ${emphasize ? "text-amber-900" : ""}`}>{label}</p>
        {hint && <p className="text-xs text-[var(--text-muted)]">{hint}</p>}
      </div>
      <p
        className={`shrink-0 font-semibold ${
          muted ? "text-[var(--text-muted)]" : emphasize ? "text-amber-900" : ""
        }`}
      >
        {value}
      </p>
    </div>
  );
}

/**
 * Previous hisaab: two columns —
 * 1) Week bill (products / deductions / ADD / outstanding before & after)
 * 2) Kharcha that week (budget, each Pay, paid total, left or extra)
 */
function PreviousHisaabCard({
  order,
  payments,
  repairs,
}: {
  order: KaarigerOrder;
  payments: KaarigerPayment[];
  repairs: OrderRepair[];
}) {
  const week = orderWeekMeta(order);
  const orderPayments = payments
    .filter((p) => p.orderId === order.id)
    .sort((a, b) => `${a.date} ${timeSortKey(a.time)}`.localeCompare(`${b.date} ${timeSortKey(b.time)}`));
  const orderRepairs = repairs.filter((r) => r.orderId === order.id && isApprovedRepair(r));
  const productsTotal = order.productsTotal ?? 0;
  const deductionLines = order.materialDeductions || [];
  const deductionsTotal =
    order.materialDeductionsTotal ??
    deductionLines.reduce((s, it) => s + (it.lineTotal || 0), 0);
  const rawMaterialDeductionLines = order.rawMaterialDeductions || [];
  const rawMaterialDeductionsTotal =
    order.rawMaterialDeductionsTotal ??
    rawMaterialDeductionLines.reduce((s, it) => s + (it.totalAmount || 0), 0);
  const repairTotal =
    order.repairDeductionTotal || orderRepairs.reduce((s, r) => s + r.totalRepairCost, 0);
  const weekKharcha = Math.max(0, order.kharchaGiven || 0);
  const carryIn = order.kharchaCarryIn || 0;
  const addBalance =
    order.addBalance != null
      ? order.addBalance
      : productsTotal - deductionsTotal - rawMaterialDeductionsTotal - repairTotal;
  const opening =
    order.openingAtCreation != null ? order.openingAtCreation : 0;
  const creditSettled = Math.max(0, order.creditApplied || 0);
  const grossClosing = opening + addBalance - weekKharcha;
  const closing =
    order.closingAtCreation != null
      ? order.closingAtCreation
      : grossClosing - creditSettled;
  const paidCash = orderPayments
    .filter((p) => !isBalanceAdjustment(p))
    .reduce((s, p) => s + p.amount, 0);
  const adjustNet = orderPayments.reduce((s, p) => {
    if (!isKharchaAdjustment(p)) return s;
    const amt = Math.max(0, p.amount || 0);
    return s + (p.adjustmentType === "increase" ? amt : -amt);
  }, 0);
  const priorOverpay = Math.max(0, carryIn);
  const paid = paidCash + priorOverpay;
  const box = orderKharchaBalance(order, paidCash, adjustNet);

  return (
    <div className="surface space-y-4 p-4">
      <div>
        <p className="font-display text-lg font-bold">{week.label}</p>
        <p className="text-xs text-[var(--text-muted)]">
          {formatDate(order.createdAt)}
          {order.productName ? ` · ${order.productName}` : ""} · Previous hisaab
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-3 rounded-2xl border border-[var(--border)] p-3">
          <p className="text-xs font-bold uppercase tracking-wider text-amber-800">
            Week bill
          </p>
          <div className="space-y-1 text-sm">
            <Row label="Pichhla Baaki (Opening)" value={money(opening)} accent="amber" bold />
            {order.products && order.products.length > 0 && (
              <>
                {order.products.map((p, i) => (
                  <Row
                    key={i}
                    label={`+ MAAL: ${productLineLabel(p)} (${p.quantity}×₹${p.pricePerPiece})`}
                    value={`+${money(p.lineTotal)}`}
                    accent="green"
                  />
                ))}
                {order.products.length > 1 && (
                  <Row label="+ MAAL (Kul Kaam)" value={`+${money(productsTotal)}`} bold accent="green" />
                )}
              </>
            )}
            <div className="my-1 rounded-lg border border-jade/30 bg-jade/10 px-2.5 py-1">
              <Row
                label="Kul Rakam (Pichhla + Maal)"
                value={money(opening + productsTotal)}
                bold
                accent="green"
              />
            </div>
            {deductionLines.map((it, i) => (
              <Row
                key={`${it.type}-${i}`}
                label={`− ${it.label || it.type}`}
                value={`−${money(it.lineTotal)}`}
                accent="red"
              />
            ))}
            {orderRepairs.length > 0
              ? orderRepairs.map((r) => (
                  <Row
                    key={r.id}
                    label={
                      r.faultyQuantity > 0
                        ? `− Repairing: ${r.productName || "Repairing"} (${r.faultyQuantity}×₹${r.faultyPricePerPiece})`
                        : `− Repairing: ${r.productName || "Repairing"}`
                    }
                    value={`−${money(r.totalRepairCost)}`}
                    accent="red"
                  />
                ))
              : repairTotal > 0 && (
                  <Row label="− Repairing" value={`−${money(repairTotal)}`} accent="red" />
                )}
            {weekKharcha > 0 && (
              <Row label="− Hafte ka kharcha (Bill par)" value={`−${money(weekKharcha)}`} accent="red" />
            )}
            {creditSettled > 0 && (
              <Row
                label="− Purana credit chukaya"
                value={`−${money(creditSettled)}`}
                accent="red"
              />
            )}
            <div className="my-1.5 rounded-xl border border-amber-300 bg-amber-50/80 px-2.5 py-1.5 shadow-sm">
              <Row label="Kul Baaki Hisaab (Total Remaining)" value={money(closing)} bold accent="amber" />
            </div>
          </div>
 
        </div>

        <div className="space-y-3 rounded-2xl border border-jade/25 bg-jade-soft/20 p-3">
          <p className="text-xs font-bold uppercase tracking-wider text-jade-deep">
            Kharcha that week
          </p>
          <div className="grid grid-cols-3 gap-2 text-center text-sm">
            <div className="rounded-xl bg-white/80 px-2 py-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Budget
              </p>
              <p className="font-bold text-jade-deep">{money(weekKharcha)}</p>
            </div>
            <div className="rounded-xl bg-white/80 px-2 py-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Paid
              </p>
              <p className="font-bold text-jade-deep">{money(paid)}</p>
            </div>
            <div className="rounded-xl bg-white/80 px-2 py-2">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                {box < 0 ? "Extra" : "Left"}
              </p>
              <p className="font-bold text-amber-900">{money(box)}</p>
            </div>
          </div>
          {carryIn !== 0 && (
            <p className="text-[11px] text-[var(--text-muted)]">
              Brought into this week: {carryIn > 0 ? `−${money(carryIn)}` : `+${money(-carryIn)}`}
            </p>
          )}
          {orderPayments.length === 0 && priorOverpay <= 0 ? (
            <p className="rounded-xl border border-dashed border-jade/30 px-3 py-4 text-center text-sm text-[var(--text-muted)]">
              No Pay recorded this week.
            </p>
          ) : (
            <div className="overflow-hidden rounded-xl border border-jade/20 bg-white/70">
              {priorOverpay > 0 && (
                <div className="flex items-center justify-between gap-3 border-b border-jade/10 px-3 py-2 text-sm">
                  <p className="font-medium">Prior overpay (from last week)</p>
                  <span className="shrink-0 font-bold text-jade-deep">{money(priorOverpay)}</span>
                </div>
              )}
              {orderPayments.map((p) => {
                const isAdj = isKharchaAdjustment(p);
                const signed =
                  isAdj && p.adjustmentType === "decrease"
                    ? `−${money(p.amount)}`
                    : isAdj
                      ? `+${money(p.amount)}`
                      : money(p.amount);
                return (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-3 border-b border-jade/10 px-3 py-2 text-sm last:border-b-0"
                  >
                    <div className="min-w-0">
                      <p className="font-medium">
                        {isAdj
                          ? p.adjustmentType === "increase"
                            ? "Kharcha increase"
                            : "Kharcha decrease"
                          : `${formatDisplayDate(p.date)}${p.time ? ` · ${formatDisplayTime(p.time)}` : ""}${
                              p.createdBy ? ` · ${p.createdBy}` : ""
                            }`}
                      </p>
                      {isAdj && (
                        <p className="text-xs text-[var(--text-muted)]">
                          {formatDisplayDate(p.date)}
                          {p.time ? ` · ${formatDisplayTime(p.time)}` : ""}
                          {p.createdBy ? ` · ${p.createdBy}` : ""}
                          {p.remarks ? ` · ${p.remarks}` : ""}
                        </p>
                      )}
                    </div>
                    <span
                      className={`shrink-0 font-bold ${
                        isAdj && p.adjustmentType === "decrease" ? "text-danger" : "text-jade-deep"
                      }`}
                    >
                      {signed}
                    </span>
                  </div>
                );
              })}
              <div className="flex items-center justify-between bg-jade-soft/50 px-3 py-2 text-sm">
                <span className="font-bold text-jade-deep">Paid total</span>
                <span className="font-bold text-jade-deep">{money(paid)}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Full, self-contained breakdown for a single order — products, deductions,
 * repairs and kharcha timeline all scoped to just this one order. Orders are
 * never merged together; each gets rendered as its own card. */
function OrderDetailCard({
  order,
  isLiveBill = false,
  payments,
  repairs,
  pendingRepairs = [],
  attachingRepairId = null,
  detachingRepairId = null,
  onAttachPendingRepair,
  onDetachRepair,
  openingBalance = 0,
  oldKharcha = 0,
  creditBalance = 0,
  onPay,
}: {
  order: KaarigerOrder;
  isLiveBill?: boolean;
  payments: KaarigerPayment[];
  repairs: OrderRepair[];
  /** Approved repairs waiting for admin to add to this bill (not deducted yet). */
  pendingRepairs?: OrderRepair[];
  attachingRepairId?: string | null;
  detachingRepairId?: string | null;
  onAttachPendingRepair?: (repairId: string) => void;
  onDetachRepair?: (repairId: string) => void;
  /** Running closing / opening from Saturday bills. */
  openingBalance?: number;
  /** Unpaid weekly kharcha carried from previous weeks. */
  oldKharcha?: number;
  /** Profile credit subtracted from Total Remaining (same as header). */
  creditBalance?: number;
  onPay?: () => void;
}) {
  const [showWhatsApp, setShowWhatsApp] = useState(false);
  const orderPayments = payments
    .filter((p) => p.orderId === order.id)
    .sort((a, b) => `${a.date} ${timeSortKey(a.time)}`.localeCompare(`${b.date} ${timeSortKey(b.time)}`));
  const orderRepairs = repairs.filter((r) => r.orderId === order.id && isApprovedRepair(r));

  const net =
    order.status !== "COMPLETED"
      ? Math.max(
          0,
          (order.originalDealAmount ?? order.totalDealAmount) - (order.repairDeductionTotal || 0)
        )
      : orderNetDeal(order);
  const paid = orderPayments
    .filter((p) => !isBalanceAdjustment(p))
    .reduce((s, p) => s + p.amount, 0);
  const adjustNet = orderPayments.reduce((s, p) => {
    if (!isKharchaAdjustment(p)) return s;
    const amt = Math.max(0, p.amount || 0);
    return s + (p.adjustmentType === "increase" ? amt : -amt);
  }, 0);
  const box = orderKharchaBalance(order, paid, adjustNet);
  const balance = box;
  const week = orderWeekMeta(order);
  const isCompleted = !isLiveBill && order.status === "COMPLETED";

  return (
    <div className="surface space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-display text-base font-bold">{week.label}</p>
            <span className={orderStatusBadge(isLiveBill ? "ASSIGNED" : order.status)}>
              {isLiveBill ? "LIVE" : order.status.replace(/_/g, " ")}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            {formatDate(order.createdAt)}
            {order.productName ? ` · ${order.productName}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm whitespace-nowrap"
            onClick={() => exportBillExcel(order, { payments: orderPayments, repairs: orderRepairs })}
            title="Export this bill to Excel"
          >
            <Download className="h-3.5 w-3.5" />
            Excel
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm whitespace-nowrap"
            onClick={() => setShowWhatsApp(true)}
            title="Share bill image on WhatsApp"
          >
            <MessageCircle className="h-3.5 w-3.5" />
            WhatsApp
          </button>
          {onPay && (
            <button type="button" className="btn btn-secondary btn-sm whitespace-nowrap" onClick={onPay}>
              <IndianRupee className="h-3.5 w-3.5" />
              Pay
            </button>
          )}
        </div>
      </div>

      {showWhatsApp && (
        <BillWhatsAppModal
          order={order}
          extras={{ payments: orderPayments, repairs: orderRepairs }}
          onClose={() => setShowWhatsApp(false)}
        />
      )}

      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-xl bg-[var(--surface-mist)] px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">Deal</p>
          <p className="font-display text-sm font-bold">{money(net)}</p>
        </div>
        <div className="rounded-xl bg-jade-soft/60 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wider text-jade-deep">Paid</p>
          <p className="font-display text-sm font-bold text-jade-deep">{money(paid)}</p>
        </div>
        <div className={`rounded-xl px-3 py-2 ${isCompleted ? "bg-jade-soft/60" : "bg-amber-50"}`}>
          <p
            className={`text-[10px] font-bold uppercase tracking-wider ${
              isCompleted ? "text-jade-deep" : "text-amber-700"
            }`}
          >
            {balance < 0 ? "Extra" : "Kharcha box"}
          </p>
          <p className={`font-display text-sm font-bold ${isCompleted ? "text-jade-deep" : "text-amber-700"}`}>
            {isCompleted && balance === 0 ? "Settled" : money(balance)}
          </p>
        </div>
      </div>

      {order.products && order.products.length > 0 && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <ShoppingBag className="h-3.5 w-3.5" />
            Products
          </p>
          <div className="overflow-hidden rounded-xl border border-[var(--border)]">
            <table className="w-full text-sm">
              <tbody>
                {order.products.map((p, i) => (
                  <tr key={i} className={i % 2 === 1 ? "bg-[var(--surface-mist)]" : undefined}>
                    <td className="px-3 py-2 font-medium">{productLineLabel(p)}</td>
                    <td className="px-3 py-2 text-[var(--text-muted)]">
                      {p.quantity} × ₹{p.pricePerPiece}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold">{money(p.lineTotal)}</td>
                  </tr>
                ))}
                <tr className="bg-jade-soft/40">
                  <td colSpan={2} className="px-3 py-2 text-xs font-bold uppercase tracking-wider text-jade-deep">
                    Products Total
                  </td>
                  <td className="px-3 py-2 text-right font-bold text-jade-deep">
                    {money(order.productsTotal ?? 0)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {(order.materialDeductions && order.materialDeductions.length > 0) && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <Package className="h-3.5 w-3.5" />
            Runner / Fitting / Astar / Material
          </p>
          <div className="overflow-hidden rounded-xl border border-[var(--border)]">
            <table className="w-full text-sm">
              <tbody>
                {order.materialDeductions?.map((it, i) => (
                  <tr key={i} className={i % 2 === 1 ? "bg-[var(--surface-mist)]" : undefined}>
                    <td className="px-3 py-2 font-medium">{it.label}</td>
                    <td className="px-3 py-2 text-[var(--text-muted)]">
                      {it.quantity} × ₹{it.pricePerPiece}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold text-danger">−{money(it.lineTotal)}</td>
                  </tr>
                ))}
                <tr className="bg-red-50">
                  <td colSpan={2} className="px-3 py-2 text-xs font-bold uppercase tracking-wider text-danger">
                    Deductions Total
                  </td>
                  <td className="px-3 py-2 text-right font-bold text-danger">
                    −{money(order.materialDeductionsTotal ?? 0)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {orderRepairs.length > 0 && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <Wrench className="h-3.5 w-3.5" />
            Repairing Deductions
          </p>
          <div className="space-y-0 divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-[var(--border)]">
            {orderRepairs.map((r) => (
              <div key={r.id} className="p-2.5 text-sm">
                {/* Header row: product name + total */}
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-[var(--text)]">
                      {r.productName || "Repairing"}
                    </p>
                    {r.faultyQuantity > 0 && (
                      <p className="text-xs text-[var(--text-muted)]">
                        Faulty: {r.faultyQuantity} pcs × {money(r.faultyPricePerPiece)}
                        {" "}= {money(r.faultyTotal)}
                      </p>
                    )}
                    <p className="text-xs text-[var(--text-faint)]">
                      {formatDate(r.createdAt)} · {r.createdBy}
                      {r.notes ? ` · ${r.notes}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    <span className="font-bold text-danger">−{money(r.totalRepairCost)}</span>
                    {isLiveBill && onDetachRepair && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm !px-2 !py-1 text-xs text-danger"
                        disabled={detachingRepairId === r.id}
                        onClick={() => onDetachRepair(r.id)}
                      >
                        {detachingRepairId === r.id ? "Removing…" : "Remove"}
                      </button>
                    )}
                  </div>
                </div>
                {/* Items breakdown */}
                {r.items && r.items.length > 0 && (
                  <div className="mt-2 rounded-lg border border-[var(--border)] overflow-hidden">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-[var(--surface-mist)]">
                          <th className="px-2 py-1.5 text-left font-semibold text-[var(--text-muted)]">Item</th>
                          <th className="px-2 py-1.5 text-right font-semibold text-[var(--text-muted)]">Qty</th>
                          <th className="px-2 py-1.5 text-right font-semibold text-[var(--text-muted)]">Rate</th>
                          <th className="px-2 py-1.5 text-right font-semibold text-[var(--text-muted)]">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.items.map((it, ii) => (
                          <tr key={ii} className="border-t border-[var(--border)]">
                            <td className="px-2 py-1.5 font-medium">{it.label}</td>
                            <td className="px-2 py-1.5 text-right text-[var(--text-muted)]">{it.quantity}</td>
                            <td className="px-2 py-1.5 text-right text-[var(--text-muted)]">{money(it.pricePerPiece)}</td>
                            <td className="px-2 py-1.5 text-right font-semibold text-danger">−{money(it.lineTotal)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
            <div className="flex items-center justify-between bg-red-50 px-3 py-2 text-sm">
              <span className="font-bold text-danger">Repair Total</span>
              <span className="font-bold text-danger">
                −{money(order.repairDeductionTotal || orderRepairs.reduce((s, r) => s + r.totalRepairCost, 0))}
              </span>
            </div>
          </div>
        </div>
      )}

      {pendingRepairs.length > 0 && !isCompleted && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-amber-800">
            <Wrench className="h-3.5 w-3.5" />
            Pending repairing (add on next bill, or attach here)
          </p>
          <div className="space-y-0 divide-y divide-[var(--border)] overflow-hidden rounded-xl border border-amber-200 bg-amber-50/40">
            {pendingRepairs.map((r) => (
              <div key={r.id} className="flex flex-wrap items-start justify-between gap-3 p-2.5 text-sm">
                <div className="min-w-0">
                  <p className="font-semibold text-[var(--text)]">
                    {r.productName || "Repairing"}
                  </p>
                  {r.faultyQuantity > 0 && (
                    <p className="text-xs text-[var(--text-muted)]">
                      Faulty: {r.faultyQuantity} pcs × {money(r.faultyPricePerPiece)} ={" "}
                      {money(r.totalRepairCost)}
                    </p>
                  )}
                  <p className="text-xs text-[var(--text-faint)]">
                    Prefer selecting at bill creation · leftover can attach to this live bill
                  </p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <span className="font-bold text-amber-900">{money(r.totalRepairCost)}</span>
                  {onAttachPendingRepair && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm whitespace-nowrap"
                      disabled={attachingRepairId === r.id}
                      onClick={() => onAttachPendingRepair(r.id)}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {attachingRepairId === r.id ? "Adding…" : "Add repairing to this bill"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {orderPayments.length > 0 && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <IndianRupee className="h-3.5 w-3.5" />
            Kharcha payments on this bill
          </p>
          <div className="overflow-hidden rounded-xl border border-[var(--border)]">
            <div className="grid grid-cols-3 gap-px bg-[var(--border)] text-center text-sm">
              <div className="bg-[var(--surface)] px-2 py-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Total
                </p>
                <p className="font-bold">{money(Math.max(0, order.kharchaGiven || 0))}</p>
              </div>
              <div className="bg-[var(--surface)] px-2 py-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Paid
                </p>
                <p className="font-bold text-jade-deep">{money(paid)}</p>
              </div>
              <div className="bg-[var(--surface)] px-2 py-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  {box < 0 ? "Extra" : "Box"}
                </p>
                <p className="font-bold text-amber-900">{money(box)}</p>
              </div>
            </div>
            {orderPayments
              .slice()
              .sort((a, b) =>
                `${a.date} ${timeSortKey(a.time)}`.localeCompare(`${b.date} ${timeSortKey(b.time)}`)
              )
              .map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between gap-3 border-t border-[var(--border)] p-2.5 text-sm"
                >
                  <p className="font-medium">
                    {formatDisplayDate(p.date)} · {formatDisplayTime(p.time)}
                    {p.createdBy ? ` · by ${p.createdBy}` : ""}
                  </p>
                  <span className="shrink-0 font-bold text-jade-deep">Paid {money(p.amount)}</span>
                </div>
              ))}
          </div>
        </div>
      )}

      <GrandTotalBox
        order={order}
        payments={orderPayments}
        openingBalance={openingBalance}
        oldKharcha={oldKharcha}
        creditBalance={creditBalance}
        isLiveBill={isLiveBill}
        billRepairs={orderRepairs}
      />
    </div>
  );
}

/**
 * Sheet-style Grand Total:
 * Opening → MAAL → deductions → week kharcha → ADD BALANCE → Closing
 * then transfer-style kharcha lines (20k, 20k…) not only a combined total.
 */
function GrandTotalBox({
  order,
  payments,
  openingBalance = 0,
  oldKharcha = 0,
  creditBalance = 0,
  isLiveBill = false,
  billRepairs = [],
}: {
  order: KaarigerOrder;
  payments: KaarigerPayment[];
  openingBalance?: number;
  oldKharcha?: number;
  creditBalance?: number;
  isLiveBill?: boolean;
  billRepairs?: OrderRepair[];
}) {
  const [showTimeline, setShowTimeline] = useState(false);
  const productsTotal = order.productsTotal ?? 0;
  const deductionLines = order.materialDeductions || [];
  const deductionsTotal =
    order.materialDeductionsTotal ??
    deductionLines.reduce((s, it) => s + (it.lineTotal || 0), 0);
  const namedRepairTotal = billRepairs.reduce((s, r) => s + r.totalRepairCost, 0);
  const repairTotal =
    namedRepairTotal > 0 ? namedRepairTotal : order.repairDeductionTotal || 0;
  const weekKharcha = Math.max(0, order.kharchaGiven || 0);
  const addBalance =
    order.addBalance != null
      ? order.addBalance
      : productsTotal - deductionsTotal - repairTotal;
  const opening =
    order.openingAtCreation != null
      ? order.openingAtCreation
      : (openingBalance ?? 0) - addBalance + weekKharcha;
  const subtotal = opening + productsTotal;
  const grossClosing = opening + addBalance - weekKharcha;
  const old = Math.max(0, oldKharcha || 0);
  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const box = orderKharchaBalance(order, paid);

  /** Credit settled on this bill at create — show only here, never on later bills. */
  const bakedCredit = Math.max(0, order.creditApplied || 0);
  const creditWasSettled = order.creditApplied != null;
  /** Legacy: unsettled profile credit shown only on the live bill until next create settles it. */
  const liveCreditFallback =
    !creditWasSettled && isLiveBill
      ? Math.min(Math.max(0, creditBalance || 0), Math.max(0, grossClosing + old))
      : 0;
  const creditShown = creditWasSettled ? bakedCredit : liveCreditFallback;
  const totalRemainingHere = creditWasSettled
    ? (order.closingAtCreation != null
        ? order.closingAtCreation
        : grossClosing - bakedCredit) + old
    : grossClosing + old - liveCreditFallback;
  const transferLines = [...payments].sort((a, b) =>
    `${a.date} ${timeSortKey(a.time)}`.localeCompare(`${b.date} ${timeSortKey(b.time)}`)
  );

  return (
    <div className="rounded-2xl border border-jade/20 bg-jade-soft/30 p-4">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-xs font-bold uppercase tracking-wider text-jade-deep">Aapka Hisaab (Grand Total)</p>
        <span className="rounded-full bg-jade/10 px-2.5 py-0.5 text-[11px] font-semibold text-jade-deep">
          Linear Calculation
        </span>
      </div>
      <div className="space-y-1.5 text-sm">
        {/* 1. Pichhla Baaki */}
        <Row label="Pichhla Baaki (Opening Balance)" value={money(opening)} accent="amber" bold />

        {/* 2. + MAAL */}
        {order.products && order.products.length > 0 ? (
          order.products.map((p, i) => (
            <Row
              key={`grand-prod-${i}`}
              label={`+ MAAL: ${productLineLabel(p)} (${p.quantity} × ₹${p.pricePerPiece})`}
              value={`+${money(p.lineTotal)}`}
              accent="green"
            />
          ))
        ) : (
          <Row label="+ MAAL (Product cost)" value={`+${money(productsTotal)}`} accent="green" />
        )}
        {order.products && order.products.length > 1 && (
          <Row label="+ MAAL (Kul Kaam)" value={`+${money(productsTotal)}`} accent="green" bold />
        )}

        {/* 3. Subtotal */}
        <div className="my-1.5 rounded-lg border border-jade/30 bg-jade/10 px-3 py-1.5">
          <Row
            label="Kul Rakam (Pichhla + Maal)"
            value={money(subtotal)}
            bold
            accent="green"
          />
        </div>

        {/* 4. Katauti */}
        <p className="pt-1 text-[11px] font-bold uppercase tracking-wider text-danger">
          Katauti (Deductions)
        </p>
        {deductionLines.length > 0
          ? deductionLines.map((it, i) => (
              <Row
                key={`${it.type}-${it.label}-${i}`}
                label={`− ${it.label || it.type} (${it.quantity ? `${it.quantity} × ₹${it.pricePerPiece}` : ""})`}
                value={`−${money(it.lineTotal)}`}
                accent="red"
              />
            ))
          : deductionsTotal > 0 && (
              <Row
                label="− Runner / Fitting / Astar / Material"
                value={`−${money(deductionsTotal)}`}
                accent="red"
              />
            )}
        {billRepairs.map((r, i) => (
          <Row
            key={`grand-repair-${r.id}-${i}`}
            label={`− Repairing: ${r.productName || "Repairing"}`}
            value={`−${money(r.totalRepairCost)}`}
            accent="red"
          />
        ))}
        {billRepairs.length === 0 && repairTotal > 0 && (
          <Row label="− Repairing" value={`−${money(repairTotal)}`} accent="red" />
        )}
        {weekKharcha > 0 && (
          <Row label="− Hafte ka kharcha (Bill par)" value={`−${money(weekKharcha)}`} accent="red" />
        )}
        {creditShown > 0 && (
          <Row
            label={creditWasSettled ? "− Purana credit chukaya" : "− Credit applied"}
            value={`−${money(creditShown)}`}
            accent="red"
          />
        )}
        {old > 0 && !creditWasSettled && (
          <Row label="+ Old kharcha on profile" value={`+${money(old)}`} accent="amber" />
        )}

        {/* 5. Total Remaining */}
        <div className="my-2 rounded-xl border border-amber-300 bg-amber-50/80 px-3 py-2.5 shadow-sm">
          <Row
            label="Kul Baaki Hisaab (Total Remaining)"
            value={money(totalRemainingHere)}
            bold
            accent="amber"
          />
        </div>

        {/* 6. Kharcha Box Summary */}
        <div className="pt-1">
          <p className="text-[11px] font-bold uppercase tracking-wider text-jade-deep">
            Hafte ka Kharcha
          </p>
          <div className="mt-1 overflow-hidden rounded-xl border border-jade/20 bg-white/70">
            <div className="grid grid-cols-3 gap-px bg-jade/10 text-center text-sm">
              <div className="bg-white px-2 py-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Budget
                </p>
                <p className="font-bold text-jade-deep">{money(weekKharcha)}</p>
              </div>
              <div className="bg-white px-2 py-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Paise Mile
                </p>
                <p className="font-bold text-jade-deep">{money(paid)}</p>
              </div>
              <div className="bg-white px-2 py-2">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  {box < 0 ? "Extra" : "Left"}
                </p>
                <p className="font-bold text-amber-900">{money(box)}</p>
              </div>
            </div>
          </div>
        </div>

        {/* 7. Collapsible Payment Timeline */}
        {transferLines.length > 0 && (
          <div className="mt-2 overflow-hidden rounded-xl border border-jade/20 bg-white/60">
            <button
              type="button"
              className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-semibold text-jade-deep hover:bg-jade/5"
              onClick={() => setShowTimeline(!showTimeline)}
            >
              <span>Paise mile ({transferLines.length} payments · {money(paid)} total)</span>
              <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                {showTimeline ? "Hide ▲" : "Show ▼"}
              </span>
            </button>
            {showTimeline && (
              <div className="border-t border-jade/10 divide-y divide-jade/10">
                {transferLines.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-[var(--text)]">
                        {formatDisplayDate(p.date)}
                        {p.time ? ` · ${formatDisplayTime(p.time)}` : ""}
                        {paymentDisplayNote(p) ? ` · ${paymentDisplayNote(p)}` : ""}
                      </p>
                    </div>
                    <span className="shrink-0 font-bold text-danger">−{money(p.amount)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Row({
  label,
  value,
  bold,
  accent,
}: {
  label: string;
  value: string;
  bold?: boolean;
  accent?: "green" | "amber" | "red";
}) {
  const accentClass =
    accent === "green"
      ? "text-jade-deep"
      : accent === "amber"
      ? "text-amber-700"
      : accent === "red"
      ? "text-danger"
      : "";
  return (
    <div className="flex items-center justify-between gap-3">
      <span className={bold ? "font-semibold text-[var(--text)]" : "text-[var(--text-muted)]"}>{label}</span>
      <span className={`${bold ? "font-bold" : "font-medium"} ${accentClass}`}>{value}</span>
    </div>
  );
}
