"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  setDoc,
  updateDoc,
} from "firebase/firestore";
import {
  Archive,
  ArrowLeft,
  Banknote,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  EyeOff,
  FileText,
  History,
  Package,
  Pencil,
  Plus,
  RotateCcw,
  Scale,
  Trash2,
  X,
} from "lucide-react";
import { getDb } from "@/lib/firebase";
import { useAuth } from "@/lib/auth-context";
import type {
  BalanceAdjustmentType,
  Employee,
  RawMaterialBill,
  RawMaterialCompany,
  RawMaterialKaarigerEntry,
  RawMaterialPayment,
  RawMaterialRoll,
} from "@/lib/types";
import PageToolbar from "@/components/admin/PageToolbar";
import AdminSearchWithDateFilter from "@/components/admin/AdminSearchWithDateFilter";
import BulkSelectBar, { SelectCheckbox } from "@/components/admin/BulkSelectBar";
import SearchSelect from "@/components/admin/SearchSelect";
import { dateInRange, dateMatchesSearch } from "@/lib/csv";
import { useSelection } from "@/lib/use-selection";

// ─── helpers ─────────────────────────────────────────────────────────────────

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function fmtDate(d: string) {
  if (!d) return "—";
  const [y, m, day] = d.split("-");
  return new Date(Number(y), Number(m) - 1, Number(day)).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function fmtTs(ts: number) {
  return new Date(ts).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function rupee(n: number) {
  return "₹" + n.toLocaleString("en-IN");
}

function uuid() {
  return crypto.randomUUID();
}

function calcKaariger(k: RawMaterialKaarigerEntry): RawMaterialKaarigerEntry {
  const totalQuantity = k.rolls.reduce((s, r) => s + (Number(r.quantity) || 0), 0);
  const totalAmount = totalQuantity * (Number(k.ratePerPiece) || 0);
  return { ...k, totalQuantity, totalAmount };
}

function emptyRoll(rollNumber: number): RawMaterialRoll {
  return { rollNumber, quantity: 0 };
}

function emptyKaariger(): RawMaterialKaarigerEntry {
  return {
    id: uuid(),
    kaarigerId: "",
    kaarigerName: "",
    materialName: "",
    ratePerPiece: 0,
    rolls: [emptyRoll(1)],
    totalQuantity: 0,
    totalAmount: 0,
    adjustmentStatus: "pending",
  };
}

function normCompany(name: string) {
  return name.trim().toLowerCase();
}

/** Active bills billed to this company name. */
function companyBilledTotal(bills: RawMaterialBill[], companyName: string): number {
  const key = normCompany(companyName);
  if (!key) return 0;
  return bills
    .filter((b) => b.status === "active" && normCompany(b.companyName || "") === key)
    .reduce((s, b) => s + (Number(b.grandTotalAmount) || 0), 0);
}

function isRawMaterialAdjustment(p: RawMaterialPayment): boolean {
  return p.adjustmentType === "increase" || p.adjustmentType === "decrease";
}

/** Net amount that reduces outstanding (payments +, decrease adj +, increase adj −). */
function paymentNetAgainstOutstanding(p: RawMaterialPayment): number {
  const amt = Number(p.amount) || 0;
  if (p.adjustmentType === "increase") return -amt;
  if (p.adjustmentType === "decrease") return amt;
  return amt;
}

function paymentsForCompany(
  payments: RawMaterialPayment[],
  company: { id: string; name: string }
): RawMaterialPayment[] {
  const key = normCompany(company.name);
  return payments.filter(
    (p) =>
      p.companyId === company.id ||
      (key && normCompany(p.companyName) === key)
  );
}

/** Cash paid only — excludes outstanding adjustments. */
function companyPaidTotal(
  payments: RawMaterialPayment[],
  company: { id: string; name: string }
): number {
  return paymentsForCompany(payments, company)
    .filter((p) => !isRawMaterialAdjustment(p))
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
}

function companyOutstanding(
  bills: RawMaterialBill[],
  payments: RawMaterialPayment[],
  company: { id: string; name: string }
): number {
  const net = paymentsForCompany(payments, company).reduce(
    (s, p) => s + paymentNetAgainstOutstanding(p),
    0
  );
  return Math.round((companyBilledTotal(bills, company.name) - net) * 100) / 100;
}

function adjustmentLabel(type: BalanceAdjustmentType): string {
  return type === "increase" ? "Outstanding increase" : "Outstanding decrease";
}

// ─── types for the form ───────────────────────────────────────────────────────

type FormKaariger = {
  id: string;
  kaarigerId: string;   // employee phone (Firestore doc id)
  materialName: string;
  ratePerPiece: string;
  rolls: { rollNumber: number; quantity: string }[];
};

function emptyFormKaariger(): FormKaariger {
  return {
    id: uuid(),
    kaarigerId: "",
    materialName: "",
    ratePerPiece: "",
    rolls: [{ rollNumber: 1, quantity: "" }],
  };
}

function calcFormKaariger(k: FormKaariger) {
  const totalQty = k.rolls.reduce((s, r) => s + (Number(r.quantity) || 0), 0);
  const rate = Number(k.ratePerPiece) || 0;
  return { totalQty, totalAmount: totalQty * rate };
}

// ─── sub-components ───────────────────────────────────────────────────────────

function KaarigerFormCard({
  idx,
  k,
  kaarigerOptions,
  onChange,
  onRemove,
  canRemove,
}: {
  idx: number;
  k: FormKaariger;
  kaarigerOptions: { id: string; label: string; sublabel?: string }[];
  onChange: (updated: FormKaariger) => void;
  onRemove: () => void;
  canRemove: boolean;
}) {
  const { totalQty, totalAmount } = calcFormKaariger(k);
  const rate = Number(k.ratePerPiece) || 0;

  function updateRoll(rollIdx: number, qty: string) {
    const rolls = k.rolls.map((r, i) => (i === rollIdx ? { ...r, quantity: qty } : r));
    onChange({ ...k, rolls });
  }

  function addRoll() {
    onChange({ ...k, rolls: [...k.rolls, { rollNumber: k.rolls.length + 1, quantity: "" }] });
  }

  function removeRoll(rollIdx: number) {
    const rolls = k.rolls
      .filter((_, i) => i !== rollIdx)
      .map((r, i) => ({ ...r, rollNumber: i + 1 }));
    onChange({ ...k, rolls });
  }

  return (
    <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-raised)] p-4 sm:p-5">
      {/* Kaariger header */}
      <div className="mb-4 flex items-center justify-between gap-3">
        <span className="text-xs font-bold uppercase tracking-widest text-[var(--jade-deep)]">
          Kaariger {idx + 1}
        </span>
        {canRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="btn-icon !h-7 !w-7 hover:!border-danger hover:!bg-red-50 hover:!text-danger"
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label className="label">Kaariger *</label>
          <SearchSelect
            value={k.kaarigerId}
            onSelect={(id) => onChange({ ...k, kaarigerId: id })}
            options={kaarigerOptions}
            placeholder="Select kaariger…"
            emptyText="No kaarigers found"
          />
        </div>
        <div>
          <label className="label">Material Name *</label>
          <input
            className="input"
            placeholder="e.g. Nafa"
            value={k.materialName}
            onChange={(e) => onChange({ ...k, materialName: e.target.value })}
          />
        </div>
        <div>
          <label className="label">Rate per Piece (₹) *</label>
          <input
            className="input"
            type="number"
            min={0}
            step="0.01"
            placeholder="0"
            value={k.ratePerPiece}
            onChange={(e) => onChange({ ...k, ratePerPiece: e.target.value })}
          />
        </div>
      </div>

      {/* Rolls */}
      <div className="mt-4">
        <p className="mb-2 text-xs font-semibold text-[var(--text-muted)]">Rolls</p>
        <div className="space-y-2">
          {k.rolls.map((roll, ri) => (
            <div key={ri} className="flex items-center gap-2">
              <span className="w-16 shrink-0 text-xs font-medium text-[var(--text-muted)]">
                Roll {roll.rollNumber}
              </span>
              <input
                className="input flex-1"
                type="number"
                min={0}
                step="any"
                placeholder="Quantity (pcs)"
                value={roll.quantity}
                onChange={(e) => updateRoll(ri, e.target.value)}
              />
              <span className="w-8 shrink-0 text-xs text-[var(--text-faint)]">pcs</span>
              {k.rolls.length > 1 && (
                <button
                  type="button"
                  onClick={() => removeRoll(ri)}
                  className="btn-icon !h-7 !w-7 shrink-0 hover:!border-danger hover:!bg-red-50 hover:!text-danger"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={addRoll}
          className="mt-2 flex items-center gap-1.5 rounded-lg border border-dashed border-[var(--jade-deep)] px-3 py-1.5 text-xs font-semibold text-[var(--jade-deep)] transition hover:bg-[var(--jade-soft)]"
        >
          <Plus size={13} /> Add Roll
        </button>
      </div>

      {/* Kaariger totals */}
      {(totalQty > 0 || rate > 0) && (
        <div className="mt-4 flex items-center justify-between rounded-xl bg-[var(--jade-soft)] px-4 py-2.5">
          <div className="text-sm text-[var(--jade-deep)]">
            <span className="font-bold">{totalQty.toLocaleString("en-IN")} pcs</span>
            {rate > 0 && (
              <span className="ml-1 text-[var(--text-muted)]">× {rupee(rate)}</span>
            )}
          </div>
          <div className="font-display text-base font-extrabold text-[var(--jade-deep)]">
            {rupee(totalAmount)}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Bill detail modal ────────────────────────────────────────────────────────

function BillDetailModal({
  bill,
  onClose,
}: {
  bill: RawMaterialBill;
  onClose: () => void;
}) {
  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-x-4 inset-y-8 z-50 mx-auto flex max-w-2xl flex-col overflow-hidden rounded-2xl bg-[var(--surface-raised)] shadow-2xl sm:inset-x-auto sm:w-full">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
          <div>
            <h3 className="font-display text-lg font-bold">Bill #{bill.billNo}</h3>
            <p className="text-sm text-[var(--text-muted)]">
              {bill.companyName && <span className="font-semibold text-[var(--text)]">{bill.companyName} · </span>}
              {fmtDate(bill.date)} · {bill.kaarigers.length} Kaariger
              {bill.kaarigers.length !== 1 ? "s" : ""}
            </p>
          </div>
          <button type="button" className="btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {bill.kaarigers.map((k, i) => (
            <div
              key={k.id}
              className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4"
            >
              <div className="mb-3 flex items-center gap-2">
                <span className="rounded-full bg-[var(--jade-soft)] px-2.5 py-0.5 text-xs font-bold text-[var(--jade-deep)]">
                  Kaariger {i + 1}
                </span>
                <span className="font-semibold">{k.kaarigerName}</span>
                {k.adjustmentStatus === "adjusted" ? (
                  <span className="ml-auto flex items-center gap-1 rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-700">
                    <CheckCircle2 size={10} /> Adjusted
                  </span>
                ) : (
                  <span className="ml-auto rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-700">
                    Pending
                  </span>
                )}
              </div>
              <div className="mb-3 flex flex-wrap gap-3 text-sm text-[var(--text-muted)]">
                <span>
                  Material: <span className="font-medium text-[var(--text)]">{k.materialName}</span>
                </span>
                <span>
                  Rate:{" "}
                  <span className="font-medium text-[var(--text)]">
                    {rupee(k.ratePerPiece)}/pc
                  </span>
                </span>
              </div>

              {/* Rolls table */}
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[var(--border)]">
                    <th className="pb-1 text-left text-xs font-semibold text-[var(--text-muted)]">
                      Roll
                    </th>
                    <th className="pb-1 text-right text-xs font-semibold text-[var(--text-muted)]">
                      Quantity
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {k.rolls.map((r) => (
                    <tr key={r.rollNumber} className="border-b border-[var(--border)]/50">
                      <td className="py-1.5 text-[var(--text-muted)]">Roll {r.rollNumber}</td>
                      <td className="py-1.5 text-right font-medium">
                        {r.quantity.toLocaleString("en-IN")} pcs
                      </td>
                    </tr>
                  ))}
                  <tr className="font-bold">
                    <td className="pt-2">Total</td>
                    <td className="pt-2 text-right text-[var(--jade-deep)]">
                      {k.totalQuantity.toLocaleString("en-IN")} pcs
                    </td>
                  </tr>
                </tbody>
              </table>

              <div className="mt-3 flex items-center justify-between rounded-xl bg-[var(--jade-soft)] px-3 py-2">
                <span className="text-sm text-[var(--jade-deep)]">Amount</span>
                <span className="font-display font-extrabold text-[var(--jade-deep)]">
                  {rupee(k.totalAmount)}
                </span>
              </div>
            </div>
          ))}
        </div>

        {/* Footer totals */}
        <div className="border-t border-[var(--border)] bg-[var(--surface)] px-5 py-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-[var(--text-muted)]">
              Grand Total Quantity:{" "}
              <span className="font-bold text-[var(--text)]">
                {bill.grandTotalQuantity.toLocaleString("en-IN")} pcs
              </span>
            </div>
            <div className="font-display text-xl font-extrabold text-[var(--jade-deep)]">
              {rupee(bill.grandTotalAmount)}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

// ─── Delete confirmation modal ────────────────────────────────────────────────

function DeleteConfirmModal({
  bill,
  onConfirm,
  onClose,
}: {
  bill: RawMaterialBill;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-x-4 top-1/2 z-50 mx-auto w-full max-w-sm -translate-y-1/2 rounded-2xl bg-[var(--surface-raised)] p-6 shadow-2xl sm:inset-x-auto">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-red-50">
          <Trash2 size={22} className="text-danger" />
        </div>
        <h3 className="mb-2 font-display text-lg font-bold">Delete Bill?</h3>
        <p className="mb-5 text-sm text-[var(--text-muted)]">
          Bill <span className="font-semibold text-[var(--text)]">#{bill.billNo}</span> will be moved
          to <span className="font-semibold">Raw Material History</span>. You can restore it later.
        </p>
        <div className="flex gap-2">
          <button type="button" className="btn btn-secondary flex-1" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn flex-1 bg-danger text-white hover:bg-red-600"
            onClick={onConfirm}
          >
            Move to History
          </button>
        </div>
      </div>
    </>
  );
}

// ─── Permanent delete confirmation ────────────────────────────────────────────

function PermanentDeleteModal({
  bill,
  onConfirm,
  onClose,
}: {
  bill: RawMaterialBill;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-x-4 top-1/2 z-50 mx-auto w-full max-w-sm -translate-y-1/2 rounded-2xl bg-[var(--surface-raised)] p-6 shadow-2xl sm:inset-x-auto">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-red-100">
          <Trash2 size={22} className="text-danger" />
        </div>
        <h3 className="mb-1 font-display text-lg font-bold text-danger">Permanently Delete?</h3>
        <p className="mb-4 text-sm text-[var(--text-muted)]">
          This will <span className="font-bold text-danger">permanently</span> delete Bill{" "}
          <span className="font-semibold">#{bill.billNo}</span>. This action cannot be undone.
        </p>
        <p className="mb-2 text-xs font-semibold text-[var(--text-muted)]">
          Type <span className="font-bold text-[var(--text)]">DELETE</span> to confirm
        </p>
        <input
          className="input mb-4"
          placeholder="DELETE"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        <div className="flex gap-2">
          <button type="button" className="btn btn-secondary flex-1" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            disabled={typed !== "DELETE"}
            className="btn flex-1 bg-danger text-white hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-40"
            onClick={onConfirm}
          >
            Delete Forever
          </button>
        </div>
      </div>
    </>
  );
}

// ─── Bill row card ────────────────────────────────────────────────────────────

function BillCard({
  bill,
  onView,
  onDelete,
}: {
  bill: RawMaterialBill;
  onView: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="mobile-card flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <button type="button" onClick={onView} className="flex flex-1 flex-col gap-1 text-left">
        <div className="flex items-center gap-2">
          <span className="font-display font-bold">#{bill.billNo}</span>
          {bill.companyName && (
            <span className="text-xs text-[var(--text-muted)]">({bill.companyName})</span>
          )}
          <span className="rounded-full bg-[var(--jade-soft)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[var(--jade-deep)]">
            Active
          </span>
        </div>
        <p className="text-xs text-[var(--text-muted)]">
          {fmtDate(bill.date)} · {bill.kaarigers.length} Kaariger
          {bill.kaarigers.length !== 1 ? "s" : ""}
        </p>
        <div className="mt-1 flex flex-wrap gap-3 text-sm">
          <span className="text-[var(--text-muted)]">
            {bill.grandTotalQuantity.toLocaleString("en-IN")} pcs
          </span>
          <span className="font-bold text-[var(--jade-deep)]">
            {rupee(bill.grandTotalAmount)}
          </span>
        </div>
        {/* Per-kaariger adjustment status */}
        <div className="mt-1.5 flex flex-wrap gap-1">
          {bill.kaarigers.map((k) => (
            <span
              key={k.id}
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                k.adjustmentStatus === "adjusted"
                  ? "bg-blue-100 text-blue-700"
                  : "bg-amber-100 text-amber-700"
              }`}
            >
              {k.kaarigerName}: {k.adjustmentStatus === "adjusted" ? "Adjusted" : "Pending"}
            </span>
          ))}
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          className="btn btn-secondary btn-sm gap-1.5"
          onClick={onView}
        >
          <FileText size={13} /> View
        </button>
        <button
          type="button"
          className="btn btn-sm gap-1.5 border border-danger/30 bg-red-50 text-danger hover:bg-red-100"
          onClick={onDelete}
        >
          <Archive size={13} /> Delete
        </button>
      </div>
    </div>
  );
}

// ─── History bill card ────────────────────────────────────────────────────────

function HistoryBillCard({
  bill,
  onView,
  onRestore,
  onPermanentDelete,
}: {
  bill: RawMaterialBill;
  onView: () => void;
  onRestore: () => void;
  onPermanentDelete: () => void;
}) {
  return (
    <div className="mobile-card flex flex-col gap-3 border-[var(--border)] opacity-80 sm:flex-row sm:items-center sm:justify-between">
      <button type="button" onClick={onView} className="flex flex-1 flex-col gap-1 text-left">
        <div className="flex items-center gap-2">
          <span className="font-display font-bold">#{bill.billNo}</span>
          {bill.companyName && (
            <span className="text-xs text-[var(--text-muted)]">({bill.companyName})</span>
          )}
          <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-danger">
            Archived
          </span>
        </div>
        <p className="text-xs text-[var(--text-muted)]">
          Bill Date: {fmtDate(bill.date)} · {bill.kaarigers.length} Kaariger
          {bill.kaarigers.length !== 1 ? "s" : ""}
        </p>
        {bill.deletedAt && (
          <p className="text-xs text-[var(--text-faint)]">
            Archived: {fmtTs(bill.deletedAt)}
          </p>
        )}
        <div className="mt-1 flex flex-wrap gap-3 text-sm">
          <span className="text-[var(--text-muted)]">
            {bill.grandTotalQuantity.toLocaleString("en-IN")} pcs
          </span>
          <span className="font-bold text-[var(--text-muted)]">
            {rupee(bill.grandTotalAmount)}
          </span>
        </div>
      </button>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn-secondary btn-sm gap-1.5"
          onClick={onView}
        >
          <FileText size={13} /> View
        </button>
        <button
          type="button"
          className="btn btn-sm gap-1.5 border border-[var(--jade-deep)]/30 bg-[var(--jade-soft)] text-[var(--jade-deep)] hover:bg-[var(--jade-soft)]/80"
          onClick={onRestore}
        >
          <RotateCcw size={13} /> Restore
        </button>
        <button
          type="button"
          className="btn btn-sm gap-1.5 border border-danger/30 bg-red-50 text-danger hover:bg-red-100"
          onClick={onPermanentDelete}
        >
          <Trash2 size={13} /> Delete Forever
        </button>
      </div>
    </div>
  );
}

// ─── Manage Companies Modal ───────────────────────────────────────────────────

function CompaniesManageModal({
  companies,
  onClose,
}: {
  companies: RawMaterialCompany[];
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");

  function nameExists(candidate: string, exceptId?: string) {
    const n = candidate.trim().toLowerCase();
    return companies.some(
      (c) => c.id !== exceptId && c.name.trim().toLowerCase() === n
    );
  }

  async function addCompany(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setMsg("Enter a company name.");
      return;
    }
    if (nameExists(trimmed)) {
      setMsg("That company is already in the list.");
      return;
    }
    setSaving(true);
    setMsg("");
    try {
      const id = crypto.randomUUID();
      await setDoc(doc(getDb(), "raw_material_companies", id), {
        id,
        name: trimmed,
        createdAt: Date.now(),
      });
      setName("");
      setMsg(`Added "${trimmed}".`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Failed to add.");
    } finally {
      setSaving(false);
    }
  }

  async function saveEdit(company: RawMaterialCompany) {
    const trimmed = editName.trim();
    if (!trimmed) {
      setMsg("Name cannot be empty.");
      return;
    }
    if (nameExists(trimmed, company.id)) {
      setMsg("That company is already in the list.");
      return;
    }
    setSaving(true);
    setMsg("");
    try {
      await updateDoc(doc(getDb(), "raw_material_companies", company.id), {
        name: trimmed,
      });
      setEditingId(null);
      setEditName("");
      setMsg(`Updated to "${trimmed}".`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Failed to update.");
    } finally {
      setSaving(false);
    }
  }

  async function deleteCompany(company: RawMaterialCompany) {
    if (!confirm(`Remove "${company.name}" from the list? Existing bills keep this name.`)) {
      return;
    }
    setSaving(true);
    setMsg("");
    try {
      await deleteDoc(doc(getDb(), "raw_material_companies", company.id));
      if (editingId === company.id) {
        setEditingId(null);
        setEditName("");
      }
      setMsg(`Removed "${company.name}".`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Failed to delete.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/40" onClick={onClose} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div
          className="surface max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto p-5"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="font-display text-lg font-bold">Companies</h3>
              <p className="mt-0.5 text-sm text-[var(--text-muted)]">
                Add suppliers here, then pick them from the dropdown when creating a bill.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-ghost shrink-0 p-2"
              onClick={onClose}
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <form onSubmit={addCompany} className="flex gap-2">
            <input
              className="input flex-1"
              placeholder="New company name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={saving}
            />
            <button type="submit" className="btn btn-primary shrink-0" disabled={saving}>
              <Plus className="h-4 w-4" />
              {saving ? "…" : "Add"}
            </button>
          </form>

          {msg && <p className="text-sm text-[var(--text-muted)]">{msg}</p>}

          <ul className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)]">
            {companies.length === 0 ? (
              <li className="px-3 py-6 text-center text-sm text-[var(--text-muted)]">
                No companies yet. Add one above.
              </li>
            ) : (
              companies.map((c) => (
                <li key={c.id} className="flex items-center gap-2 px-3 py-2.5 text-sm">
                  {editingId === c.id ? (
                    <>
                      <input
                        className="input flex-1 !py-1.5"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        autoFocus
                        disabled={saving}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm shrink-0"
                        disabled={saving}
                        onClick={() => saveEdit(c)}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm shrink-0"
                        disabled={saving}
                        onClick={() => {
                          setEditingId(null);
                          setEditName("");
                        }}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <p className="min-w-0 flex-1 truncate font-medium">{c.name}</p>
                      <button
                        type="button"
                        className="btn btn-ghost shrink-0 p-2"
                        onClick={() => {
                          setEditingId(c.id);
                          setEditName(c.name);
                          setMsg("");
                        }}
                        aria-label={`Edit ${c.name}`}
                      >
                        <Pencil className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost shrink-0 p-2 text-red-600"
                        onClick={() => deleteCompany(c)}
                        aria-label={`Delete ${c.name}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </>
                  )}
                </li>
              ))
            )}
          </ul>
        </div>
      </div>
    </>
  );
}

// ─── Add Bill Modal ───────────────────────────────────────────────────────────

function AddBillModal({
  onClose,
  onSave,
  saving,
  kaarigers,
  companies,
  initialBill,
}: {
  onClose: () => void;
  onSave: (bill: Omit<RawMaterialBill, "id" | "createdAt" | "createdBy">) => void;
  saving: boolean;
  kaarigers: Employee[];
  companies: RawMaterialCompany[];
  initialBill?: RawMaterialBill;
}) {
  const isEdit = !!initialBill;

  const [billNo, setBillNo] = useState(initialBill?.billNo ?? "");
  const [date, setDate] = useState(initialBill?.date ?? today());
  const [companyName, setCompanyName] = useState(initialBill?.companyName ?? "");
  const [kaarigerEntries, setKaarigerEntries] = useState<FormKaariger[]>(() => {
    if (initialBill?.kaarigers?.length) {
      return initialBill.kaarigers.map((k) => ({
        id: k.id,
        kaarigerId: k.kaarigerId,
        materialName: k.materialName,
        ratePerPiece: String(k.ratePerPiece),
        rolls: k.rolls.map((r) => ({ rollNumber: r.rollNumber, quantity: String(r.quantity) })),
      }));
    }
    return [emptyFormKaariger()];
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const kaarigerOptions = kaarigers.map((k) => ({
    id: k.phone,
    label: k.name,
    sublabel: k.phone,
  }));

  const companyOptions = useMemo(() => {
    const opts = companies.map((c) => ({ id: c.name, label: c.name }));
    // Keep legacy typed names selectable when editing an old bill
    const current = companyName.trim();
    if (current && !opts.some((o) => o.id.toLowerCase() === current.toLowerCase())) {
      opts.unshift({ id: current, label: `${current} (saved)` });
    }
    return opts;
  }, [companies, companyName]);

  function updateKaariger(idx: number, updated: FormKaariger) {
    setKaarigerEntries((ks) => ks.map((k, i) => (i === idx ? updated : k)));
  }

  function addKaariger() {
    setKaarigerEntries((ks) => [...ks, emptyFormKaariger()]);
  }

  function removeKaariger(idx: number) {
    setKaarigerEntries((ks) => ks.filter((_, i) => i !== idx));
  }

  const grandTotals = useMemo(() => {
    return kaarigerEntries.reduce(
      (acc, k) => {
        const { totalQty, totalAmount } = calcFormKaariger(k);
        return { qty: acc.qty + totalQty, amount: acc.amount + totalAmount };
      },
      { qty: 0, amount: 0 }
    );
  }, [kaarigerEntries]);

  function validate(): boolean {
    const errs: Record<string, string> = {};
    if (!billNo.trim()) errs.billNo = "Bill No. is required.";
    if (!date) errs.date = "Date is required.";
    kaarigerEntries.forEach((k, i) => {
      if (!k.kaarigerId) errs[`k${i}_name`] = `Kaariger ${i + 1}: Please select a Kaariger.`;
      if (!k.materialName.trim()) errs[`k${i}_material`] = `Kaariger ${i + 1}: Material is required.`;
      if (!k.ratePerPiece || Number(k.ratePerPiece) <= 0)
        errs[`k${i}_rate`] = `Kaariger ${i + 1}: Rate must be > 0.`;
      const hasQty = k.rolls.some((r) => Number(r.quantity) > 0);
      if (!hasQty) errs[`k${i}_rolls`] = `Kaariger ${i + 1}: At least one roll must have a quantity.`;
    });
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!validate()) return;

    const builtKaarigers: RawMaterialKaarigerEntry[] = kaarigerEntries.map((k) => {
      const kaarigName = kaarigers.find((emp) => emp.phone === k.kaarigerId)?.name || k.kaarigerId;
      const rolls: RawMaterialRoll[] = k.rolls.map((r) => ({
        rollNumber: r.rollNumber,
        quantity: Number(r.quantity) || 0,
      }));
      const entry: RawMaterialKaarigerEntry = {
        id: k.id,
        kaarigerId: k.kaarigerId,
        kaarigerName: kaarigName,
        materialName: k.materialName.trim(),
        ratePerPiece: Number(k.ratePerPiece) || 0,
        rolls,
        totalQuantity: 0,
        totalAmount: 0,
        adjustmentStatus: "pending",
      };
      return calcKaariger(entry);
    });

    const grandTotalQuantity = builtKaarigers.reduce((s, k) => s + k.totalQuantity, 0);
    const grandTotalAmount = builtKaarigers.reduce((s, k) => s + k.totalAmount, 0);

    onSave({
      billNo: billNo.trim(),
      date,
      companyName: companyName.trim(),
      kaarigers: builtKaarigers,
      grandTotalQuantity,
      grandTotalAmount,
      status: "active",
    });
  }

  const errorList = Object.values(errors);

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-x-2 inset-y-4 z-50 mx-auto flex max-w-2xl flex-col overflow-hidden rounded-2xl bg-[var(--surface)] shadow-2xl sm:inset-x-auto sm:w-full">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-raised)] px-5 py-4">
          <div>
            <h3 className="font-display text-lg font-bold">
              {isEdit ? `Edit Bill #${initialBill!.billNo}` : "New Raw Material Bill"}
            </h3>
            <p className="text-xs text-[var(--text-muted)]">
              {isEdit ? "Update bill details and kaariger entries" : "Fill in bill details and add Kaarigers"}
            </p>
          </div>
          <button type="button" className="btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {/* Form body */}
        <form
          id="add-bill-form"
          onSubmit={handleSave}
          className="flex-1 space-y-4 overflow-y-auto p-5"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Bill info */}
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="label">Bill No. *</label>
              <input
                className={`input ${errors.billNo ? "border-danger" : ""}`}
                placeholder="e.g. RM-001"
                value={billNo}
                onChange={(e) => setBillNo(e.target.value)}
              />
              {errors.billNo && <p className="mt-1 text-xs text-danger">{errors.billNo}</p>}
            </div>
            <div>
              <label className="label">Date *</label>
              <input
                className={`input ${errors.date ? "border-danger" : ""}`}
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
            <div>
              <label className="label">Company</label>
              {companyOptions.length === 0 ? (
                <p className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2.5 text-sm text-[var(--text-muted)]">
                  No companies yet. Close this form and tap <strong>Companies</strong> to add suppliers.
                </p>
              ) : (
                <SearchSelect
                  value={companyName}
                  onSelect={(id) => setCompanyName(id)}
                  options={companyOptions}
                  placeholder="Select company…"
                  emptyText="No company matches"
                />
              )}
            </div>
          </div>

          {/* Validation errors */}
          {errorList.length > 0 && (
            <div className="rounded-xl border border-danger/30 bg-red-50 p-3">
              <p className="mb-1 text-xs font-bold text-danger">Please fix the following:</p>
              <ul className="list-inside list-disc space-y-0.5">
                {errorList.map((e, i) => (
                  <li key={i} className="text-xs text-danger">
                    {e}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Kaarigers */}
          <div className="space-y-3">
            {kaarigerEntries.map((k, i) => (
              <KaarigerFormCard
                key={k.id}
                idx={i}
                k={k}
                kaarigerOptions={kaarigerOptions}
                onChange={(updated) => updateKaariger(i, updated)}
                onRemove={() => removeKaariger(i)}
                canRemove={kaarigerEntries.length > 1}
              />
            ))}
          </div>

          <button
            type="button"
            onClick={addKaariger}
            className="flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--jade-deep)]/40 py-3 text-sm font-semibold text-[var(--jade-deep)] transition hover:border-[var(--jade-deep)] hover:bg-[var(--jade-soft)]"
          >
            <Plus size={16} /> Add Kaariger
          </button>

          {/* Grand totals */}
          {grandTotals.qty > 0 && (
            <div className="rounded-2xl border border-[var(--jade-deep)]/20 bg-gradient-to-r from-[var(--jade-soft)] to-white p-4">
              <p className="mb-2 text-xs font-bold uppercase tracking-widest text-[var(--jade-deep)]">
                Grand Total
              </p>
              <div className="flex items-center justify-between">
                <span className="text-[var(--jade-deep)]">
                  {grandTotals.qty.toLocaleString("en-IN")} pcs across {kaarigerEntries.length} Kaariger
                  {kaarigerEntries.length !== 1 ? "s" : ""}
                </span>
                <span className="font-display text-2xl font-extrabold text-[var(--jade-deep)]">
                  {rupee(grandTotals.amount)}
                </span>
              </div>
            </div>
          )}
        </form>

        {/* Footer */}
        <div className="flex gap-2 border-t border-[var(--border)] bg-[var(--surface-raised)] px-5 py-4">
          <button type="button" className="btn btn-secondary flex-1" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            form="add-bill-form"
            className="btn btn-primary flex-1"
            disabled={saving}
          >
            {saving ? "Saving…" : isEdit ? "Save Changes" : "Save Bill"}
          </button>
        </div>
      </div>
    </>
  );
}

// ─── Pay company modal ────────────────────────────────────────────────────────

function PayCompanyModal({
  companies,
  bills,
  payments,
  saving,
  initialCompanyId,
  onClose,
  onPay,
}: {
  companies: RawMaterialCompany[];
  bills: RawMaterialBill[];
  payments: RawMaterialPayment[];
  saving: boolean;
  initialCompanyId?: string;
  onClose: () => void;
  onPay: (payload: {
    companyId: string;
    companyName: string;
    amount: number;
    date: string;
    remarks: string;
  }) => void;
}) {
  const [companyId, setCompanyId] = useState(initialCompanyId || "");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today());
  const [remarks, setRemarks] = useState("");

  const company = companies.find((c) => c.id === companyId) || null;
  const billed = company ? companyBilledTotal(bills, company.name) : 0;
  const paid = company ? companyPaidTotal(payments, company) : 0;
  const outstanding = company ? companyOutstanding(bills, payments, company) : 0;
  const payAmt = Number(amount) || 0;
  const afterPay = Math.round((outstanding - payAmt) * 100) / 100;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!company) {
      alert("Select a company.");
      return;
    }
    if (payAmt <= 0) {
      alert("Enter a payment amount greater than 0.");
      return;
    }
    if (!date) {
      alert("Pick a payment date.");
      return;
    }
    onPay({
      companyId: company.id,
      companyName: company.name,
      amount: Math.round(payAmt * 100) / 100,
      date,
      remarks: remarks.trim(),
    });
  }

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 pt-16 sm:items-center sm:pt-4">
        <div
          className="w-full max-w-md overflow-hidden rounded-2xl bg-[var(--surface-raised)] shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-4">
            <div className="flex items-center gap-2">
              <Banknote className="h-5 w-5 text-[var(--jade-deep)]" />
              <h3 className="font-display text-lg font-bold">Pay company</h3>
            </div>
            <button type="button" className="btn-icon" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>
          <form onSubmit={submit} className="space-y-4 p-5">
            <div>
              <label className="label">Company</label>
              <select
                className="input"
                value={companyId}
                onChange={(e) => {
                  setCompanyId(e.target.value);
                  setAmount("");
                }}
                required
              >
                <option value="">Select company…</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {companies.length === 0 && (
                <p className="mt-1.5 text-xs text-[var(--text-muted)]">
                  Add a company first via the Companies button.
                </p>
              )}
            </div>

            {company && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-sm">
                <div className="flex justify-between gap-2">
                  <span className="text-amber-900/80">Billed (active)</span>
                  <span className="font-semibold text-amber-950">{rupee(billed)}</span>
                </div>
                <div className="mt-1 flex justify-between gap-2">
                  <span className="text-amber-900/80">Already paid</span>
                  <span className="font-semibold text-amber-950">{rupee(paid)}</span>
                </div>
                <div className="mt-2 flex justify-between gap-2 border-t border-amber-200 pt-2">
                  <span className="font-bold text-amber-950">Outstanding</span>
                  <span
                    className={`font-bold ${
                      outstanding > 0 ? "text-danger" : "text-[var(--jade-deep)]"
                    }`}
                  >
                    {rupee(outstanding)}
                  </span>
                </div>
              </div>
            )}

            <div>
              <label className="label">Pay amount</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0"
                required
              />
              {company && payAmt > 0 && (
                <p className="mt-1.5 text-xs text-[var(--text-muted)]">
                  After pay: <strong>{rupee(afterPay)}</strong> outstanding
                </p>
              )}
            </div>

            <div>
              <label className="label">Date</label>
              <input
                className="input"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>

            <div>
              <label className="label">Remarks (optional)</label>
              <input
                className="input"
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                placeholder="UPI / cheque / note…"
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={saving || !company || payAmt <= 0}
              >
                {saving ? "Saving…" : `Pay ${payAmt > 0 ? rupee(payAmt) : ""}`}
              </button>
            </div>
          </form>
        </div>
      </div>
    </>
  );
}

function AdjustOutstandingModal({
  company,
  bills,
  payments,
  saving,
  onClose,
  onAdjust,
}: {
  company: RawMaterialCompany;
  bills: RawMaterialBill[];
  payments: RawMaterialPayment[];
  saving: boolean;
  onClose: () => void;
  onAdjust: (payload: {
    companyId: string;
    companyName: string;
    amount: number;
    type: BalanceAdjustmentType;
    date: string;
    reason: string;
  }) => void;
}) {
  const [type, setType] = useState<BalanceAdjustmentType>("increase");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");

  const outstanding = companyOutstanding(bills, payments, company);
  const amt = Number(amount) || 0;
  const after =
    Math.round((type === "increase" ? outstanding + amt : outstanding - amt) * 100) / 100;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!Number.isFinite(amt) || amt <= 0) {
      setError("Enter an amount greater than 0.");
      return;
    }
    if (!date) {
      setError("Pick a date.");
      return;
    }
    if (!reason.trim()) {
      setError("Reason is required.");
      return;
    }
    setError("");
    onAdjust({
      companyId: company.id,
      companyName: company.name,
      amount: Math.round(amt * 100) / 100,
      type,
      date,
      reason: reason.trim(),
    });
  }

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm"
        onClick={() => {
          if (!saving) onClose();
        }}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <form
          onSubmit={submit}
          className="w-full max-w-sm space-y-4 rounded-2xl bg-[var(--surface-raised)] p-5 shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="font-display text-lg font-bold">Adjust Outstanding</h3>
              <p className="text-xs text-[var(--text-muted)]">
                Manual change for {company.name} — kept in Transactions.
              </p>
            </div>
            <button
              type="button"
              className="btn-icon"
              disabled={saving}
              onClick={onClose}
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>

          <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-amber-900/70">
              Current outstanding
            </p>
            <p
              className={`font-display text-xl font-bold ${
                outstanding > 0 ? "text-danger" : "text-[var(--jade-deep)]"
              }`}
            >
              {rupee(outstanding)}
            </p>
          </div>

          <div>
            <label className="label">Adjustment type</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                className={`btn btn-sm justify-center ${
                  type === "increase" ? "btn-primary" : "btn-secondary"
                }`}
                disabled={saving}
                onClick={() => setType("increase")}
              >
                Increase
              </button>
              <button
                type="button"
                className={`btn btn-sm justify-center ${
                  type === "decrease" ? "btn-primary" : "btn-secondary"
                }`}
                disabled={saving}
                onClick={() => setType("decrease")}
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
              value={amount}
              disabled={saving}
              onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
              placeholder="0"
              required
              autoFocus
            />
          </div>

          <div>
            <label className="label">Date</label>
            <input
              className="input"
              type="date"
              value={date}
              disabled={saving}
              onChange={(e) => setDate(e.target.value)}
              required
            />
          </div>

          <div>
            <label className="label">Reason</label>
            <input
              className="input"
              type="text"
              value={reason}
              disabled={saving}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why is outstanding changing?"
              required
            />
          </div>

          {amt > 0 && (
            <div className="rounded-xl border border-[var(--jade)]/25 bg-[var(--jade-soft)]/40 px-3 py-2.5 text-sm">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--jade-deep)]">
                After confirmation
              </p>
              <p className="font-display text-lg font-bold text-[var(--jade-deep)]">
                {rupee(after)}
              </p>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                {rupee(outstanding)} {type === "increase" ? "+" : "−"} {rupee(amt)}
              </p>
            </div>
          )}

          {error && <p className="text-sm text-danger">{error}</p>}

          <div className="flex gap-2 pt-1">
            <button
              type="button"
              className="btn btn-secondary flex-1"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary flex-1" disabled={saving}>
              {saving ? "Saving…" : "Confirm"}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}

function EditPaymentModal({
  payment,
  companies,
  saving,
  onClose,
  onSave,
}: {
  payment: RawMaterialPayment;
  companies: RawMaterialCompany[];
  saving: boolean;
  onClose: () => void;
  onSave: (payload: {
    companyId: string;
    companyName: string;
    amount: number;
    date: string;
    remarks: string;
  }) => void;
}) {
  const isAdj = isRawMaterialAdjustment(payment);
  const [companyId, setCompanyId] = useState(payment.companyId);
  const [amount, setAmount] = useState(String(payment.amount));
  const [date, setDate] = useState(payment.date);
  const [remarks, setRemarks] = useState(payment.remarks || "");

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const company = companies.find((c) => c.id === companyId);
    const name = company?.name || payment.companyName;
    const payAmt = Number(amount) || 0;
    if (!companyId || !name.trim()) {
      alert("Select a company.");
      return;
    }
    if (payAmt <= 0) {
      alert("Enter an amount greater than 0.");
      return;
    }
    if (isAdj && !remarks.trim()) {
      alert("Reason is required for adjustments.");
      return;
    }
    onSave({
      companyId,
      companyName: name,
      amount: Math.round(payAmt * 100) / 100,
      date,
      remarks: remarks.trim(),
    });
  }

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 pt-16 sm:items-center sm:pt-4">
        <div
          className="w-full max-w-md overflow-hidden rounded-2xl bg-[var(--surface-raised)] shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-4">
            <h3 className="font-display text-lg font-bold">
              {isAdj ? "Edit adjustment" : "Edit payment"}
            </h3>
            <button type="button" className="btn-icon" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>
          <form onSubmit={submit} className="space-y-4 p-5">
            {isAdj && payment.adjustmentType && (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3 py-2 text-sm">
                <span className="font-semibold text-[var(--text)]">
                  {adjustmentLabel(payment.adjustmentType)}
                </span>
              </div>
            )}
            <div>
              <label className="label">Company</label>
              <select
                className="input"
                value={companyId}
                onChange={(e) => setCompanyId(e.target.value)}
                required
                disabled={isAdj}
              >
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
                {!companies.some((c) => c.id === companyId) && (
                  <option value={companyId}>{payment.companyName}</option>
                )}
              </select>
            </div>
            <div>
              <label className="label">Amount</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="label">Date</label>
              <input
                className="input"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="label">{isAdj ? "Reason" : "Remarks"}</label>
              <input
                className="input"
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                required={isAdj}
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </>
  );
}

// ─── Company detail (bills + payments) ────────────────────────────────────────

function CompanyDetailView({
  company,
  bills,
  payments,
  onBack,
  onViewBill,
  onPay,
  onAdjust,
  onEditPayment,
  onDeletePayment,
}: {
  company: RawMaterialCompany;
  bills: RawMaterialBill[];
  payments: RawMaterialPayment[];
  onBack: () => void;
  onViewBill: (bill: RawMaterialBill) => void;
  onPay: () => void;
  onAdjust: () => void;
  onEditPayment: (p: RawMaterialPayment) => void;
  onDeletePayment: (p: RawMaterialPayment) => void;
}) {
  const key = normCompany(company.name);
  const companyBills = useMemo(
    () =>
      bills
        .filter(
          (b) =>
            b.status === "active" &&
            normCompany(b.companyName || "") === key
        )
        .sort((a, b) => b.createdAt - a.createdAt),
    [bills, key]
  );
  const companyPayments = useMemo(
    () =>
      payments
        .filter(
          (p) =>
            (company.id && p.companyId === company.id) ||
            (key && normCompany(p.companyName) === key)
        )
        .sort((a, b) => {
          if (a.date !== b.date) return b.date.localeCompare(a.date);
          return b.createdAt - a.createdAt;
        }),
    [payments, company.id, key]
  );

  const billed = companyBilledTotal(bills, company.name);
  const paid = companyPaidTotal(payments, company);
  const outstanding = companyOutstanding(bills, payments, company);

  const paymentCount = companyPayments.filter((p) => !isRawMaterialAdjustment(p)).length;
  const adjustCount = companyPayments.filter((p) => isRawMaterialAdjustment(p)).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
          <ArrowLeft size={14} />
          Back
        </button>
        <button type="button" className="btn btn-secondary btn-sm ml-auto" onClick={onAdjust}>
          <Scale size={14} />
          Adjust
        </button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onPay}>
          <Banknote size={14} />
          Pay
        </button>
      </div>

      <div className="surface p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--jade-soft)]">
            <Building2 className="h-5 w-5 text-[var(--jade-deep)]" />
          </div>
          <div className="min-w-0">
            <h3 className="font-display text-xl font-bold">{company.name}</h3>
            <p className="text-sm text-[var(--text-muted)]">
              {companyBills.length} bill{companyBills.length !== 1 ? "s" : ""} ·{" "}
              {paymentCount} payment{paymentCount !== 1 ? "s" : ""}
              {adjustCount > 0
                ? ` · ${adjustCount} adjustment${adjustCount !== 1 ? "s" : ""}`
                : ""}
            </p>
          </div>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3.5 py-3">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Billed
            </p>
            <p className="mt-1 font-display text-lg font-bold">{rupee(billed)}</p>
          </div>
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-mist)] px-3.5 py-3">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Paid
            </p>
            <p className="mt-1 font-display text-lg font-bold text-[var(--jade-deep)]">
              {rupee(paid)}
            </p>
          </div>
          <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-3.5 py-3">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-900/70">
              Outstanding
            </p>
            <p
              className={`mt-1 font-display text-lg font-bold ${
                outstanding > 0 ? "text-danger" : "text-[var(--jade-deep)]"
              }`}
            >
              {rupee(outstanding)}
            </p>
          </div>
        </div>
      </div>

      <div className="surface overflow-hidden">
        <div className="border-b border-[var(--border)] px-4 py-3">
          <p className="font-display text-sm font-bold">Bills</p>
        </div>
        {companyBills.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-[var(--text-muted)]">
            No active bills for this company.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Bill No.</th>
                  <th>Date</th>
                  <th>Qty</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th className="text-right">View</th>
                </tr>
              </thead>
              <tbody>
                {companyBills.map((bill) => (
                  <tr key={bill.id}>
                    <td className="font-semibold">#{bill.billNo}</td>
                    <td className="text-[var(--text-muted)]">{fmtDate(bill.date)}</td>
                    <td>{bill.grandTotalQuantity.toLocaleString("en-IN")} pcs</td>
                    <td className="font-bold text-[var(--jade-deep)]">
                      {rupee(bill.grandTotalAmount)}
                    </td>
                    <td>
                      {bill.hidden ? (
                        <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                          Hidden
                        </span>
                      ) : (
                        <span className="badge badge-success">Active</span>
                      )}
                    </td>
                    <td className="text-right">
                      <button
                        type="button"
                        className="btn-icon !h-8 !w-8"
                        title="View bill"
                        onClick={() => onViewBill(bill)}
                      >
                        <FileText size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="surface overflow-hidden">
        <div className="border-b border-[var(--border)] px-4 py-3">
          <p className="font-display text-sm font-bold">Transactions</p>
        </div>
        {companyPayments.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-[var(--text-muted)]">
            No payments yet. Tap Pay or Adjust to record one.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Amount</th>
                  <th>Remarks</th>
                  <th>By</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {companyPayments.map((p) => {
                  const isAdj = isRawMaterialAdjustment(p);
                  const amountClass =
                    isAdj && p.adjustmentType === "increase"
                      ? "text-danger"
                      : "text-[var(--jade-deep)]";
                  return (
                    <tr key={p.id}>
                      <td className="text-[var(--text-muted)]">{fmtDate(p.date)}</td>
                      <td>
                        {isAdj && p.adjustmentType ? (
                          <span className="text-xs font-semibold text-[var(--text)]">
                            {adjustmentLabel(p.adjustmentType)}
                          </span>
                        ) : (
                          <span className="text-xs font-semibold text-[var(--jade-deep)]">
                            Payment
                          </span>
                        )}
                      </td>
                      <td className={`font-bold ${amountClass}`}>
                        {isAdj && p.adjustmentType === "increase" ? "+" : ""}
                        {isAdj && p.adjustmentType === "decrease" ? "−" : ""}
                        {rupee(p.amount)}
                      </td>
                      <td className="text-[var(--text-muted)]">{p.remarks || "—"}</td>
                      <td className="text-[var(--text-muted)]">{p.createdBy || "—"}</td>
                      <td className="text-right">
                        <div className="inline-flex gap-1">
                          <button
                            type="button"
                            className="btn-icon !h-8 !w-8"
                            title="Edit"
                            onClick={() => onEditPayment(p)}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            className="btn-icon !h-8 !w-8 hover:!border-danger hover:!bg-red-50 hover:!text-danger"
                            title="Delete"
                            onClick={() => onDeletePayment(p)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function RawMaterialPage() {
  const { session } = useAuth();
  const [bills, setBills] = useState<RawMaterialBill[]>([]);
  const [companies, setCompanies] = useState<RawMaterialCompany[]>([]);
  const [payments, setPayments] = useState<RawMaterialPayment[]>([]);
  const [kaarigers, setKaarigers] = useState<Employee[]>([]);
  const [search, setSearch] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [tab, setTab] = useState<"active" | "hidden" | "history" | "transactions">("active");
  const [showAddModal, setShowAddModal] = useState(false);
  const [showCompaniesModal, setShowCompaniesModal] = useState(false);
  const [showPayModal, setShowPayModal] = useState(false);
  const [showAdjustModal, setShowAdjustModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [viewBill, setViewBill] = useState<RawMaterialBill | null>(null);
  const [editBill, setEditBill] = useState<RawMaterialBill | null>(null);
  const [deletingBill, setDeletingBill] = useState<RawMaterialBill | null>(null);
  const [permDeleteBill, setPermDeleteBill] = useState<RawMaterialBill | null>(null);
  const [editPayment, setEditPayment] = useState<RawMaterialPayment | null>(null);
  const [deletePayment, setDeletePayment] = useState<RawMaterialPayment | null>(null);
  const [expandedBills, setExpandedBills] = useState<Set<string>>(new Set());
  const [detailCompany, setDetailCompany] = useState<RawMaterialCompany | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [payPrefillCompanyId, setPayPrefillCompanyId] = useState<string | undefined>();

  // Load kaarigers once
  useEffect(() => {
    getDocs(collection(getDb(), "employees")).then((snap) => {
      setKaarigers(
        snap.docs
          .filter((d) => d.data().role === "KAARIGER")
          .map((d) => ({
            id: d.id,
            name: (d.data().name as string) || d.id,
            phone: (d.data().phone as string) || d.id,
            joiningDate: "",
            monthlySalary: 0,
            attendancePercentage: 0,
            role: "KAARIGER" as const,
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      );
    });
  }, []);

  useEffect(() => {
    const unsub = onSnapshot(collection(getDb(), "raw_material_bills"), (snap) => {
      setBills(
        snap.docs
          .map((d) => {
            const data = d.data() as Omit<RawMaterialBill, "id">;
            return { id: d.id, ...data };
          })
          .sort((a, b) => b.createdAt - a.createdAt)
      );
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const unsub = onSnapshot(collection(getDb(), "raw_material_companies"), (snap) => {
      setCompanies(
        snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              name: (data.name as string) || "",
              createdAt: (data.createdAt as number) || 0,
            } satisfies RawMaterialCompany;
          })
          .filter((c) => c.name.trim().length > 0)
          .sort((a, b) => a.name.localeCompare(b.name))
      );
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const unsub = onSnapshot(collection(getDb(), "raw_material_payments"), (snap) => {
      setPayments(
        snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              companyId: (data.companyId as string) || "",
              companyName: (data.companyName as string) || "",
              amount: Number(data.amount) || 0,
              date: (data.date as string) || "",
              remarks: (data.remarks as string) || "",
              createdAt: (data.createdAt as number) || 0,
              createdBy: (data.createdBy as string) || "",
              updatedAt: (data.updatedAt as number) || undefined,
              adjustmentType:
                data.adjustmentType === "increase" || data.adjustmentType === "decrease"
                  ? (data.adjustmentType as BalanceAdjustmentType)
                  : undefined,
            } satisfies RawMaterialPayment;
          })
          .sort((a, b) => {
            if (a.date !== b.date) return b.date.localeCompare(a.date);
            return b.createdAt - a.createdAt;
          })
      );
    });
    return () => unsub();
  }, []);

  const activeBills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bills
      .filter((b) => b.status === "active" && !b.hidden)
      .filter((b) => {
        if (dateFrom || dateTo) {
          if (!dateInRange(b.date, dateFrom, dateTo)) return false;
        }
        if (!q) return true;
        return (
          b.billNo.toLowerCase().includes(q) ||
          (b.companyName && b.companyName.toLowerCase().includes(q)) ||
          dateMatchesSearch(b.date, q) ||
          b.kaarigers.some(
            (k) =>
              k.kaarigerName.toLowerCase().includes(q) ||
              k.materialName.toLowerCase().includes(q)
          )
        );
      });
  }, [bills, search, dateFrom, dateTo]);

  const visibleActiveIds = useMemo(() => activeBills.map((b) => b.id), [activeBills]);
  const selection = useSelection(visibleActiveIds);

  const hiddenBills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bills
      .filter((b) => b.status === "active" && !!b.hidden)
      .filter((b) => {
        if (dateFrom || dateTo) {
          if (!dateInRange(b.date, dateFrom, dateTo)) return false;
        }
        if (!q) return true;
        return (
          b.billNo.toLowerCase().includes(q) ||
          (b.companyName && b.companyName.toLowerCase().includes(q)) ||
          dateMatchesSearch(b.date, q) ||
          b.kaarigers.some(
            (k) =>
              k.kaarigerName.toLowerCase().includes(q) ||
              k.materialName.toLowerCase().includes(q)
          )
        );
      });
  }, [bills, search, dateFrom, dateTo]);

  const historyBills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bills
      .filter((b) => b.status === "deleted")
      .filter((b) => {
        if (dateFrom || dateTo) {
          if (!dateInRange(b.date, dateFrom, dateTo)) return false;
        }
        if (!q) return true;
        return (
          b.billNo.toLowerCase().includes(q) ||
          (b.companyName && b.companyName.toLowerCase().includes(q)) ||
          dateMatchesSearch(b.date, q) ||
          b.kaarigers.some(
            (k) =>
              k.kaarigerName.toLowerCase().includes(q) ||
              k.materialName.toLowerCase().includes(q)
          )
        );
      });
  }, [bills, search, dateFrom, dateTo]);

  // Stat summaries
  const activeStats = useMemo(() => ({
    bills: activeBills.length,
    qty: activeBills.reduce((s, b) => s + b.grandTotalQuantity, 0),
    amount: activeBills.reduce((s, b) => s + b.grandTotalAmount, 0),
  }), [activeBills]);

  const totalOutstanding = useMemo(() => {
    return companies.reduce(
      (s, c) => s + Math.max(0, companyOutstanding(bills, payments, c)),
      0
    );
  }, [companies, bills, payments]);

  const filteredPayments = useMemo(() => {
    const q = search.trim().toLowerCase();
    return payments.filter((p) => {
      if (dateFrom || dateTo) {
        if (!dateInRange(p.date, dateFrom, dateTo)) return false;
      }
      if (!q) return true;
      return (
        p.companyName.toLowerCase().includes(q) ||
        dateMatchesSearch(p.date, q) ||
        (p.remarks || "").toLowerCase().includes(q) ||
        String(p.amount).includes(q)
      );
    });
  }, [payments, search, dateFrom, dateTo]);

  async function handleSaveBill(
    partial: Omit<RawMaterialBill, "id" | "createdAt" | "createdBy">
  ) {
    setSaving(true);
    try {
      const id = uuid();
      const bill: RawMaterialBill = {
        ...partial,
        id,
        createdAt: Date.now(),
        createdBy: session?.name || "Admin",
      };
      await setDoc(doc(getDb(), "raw_material_bills", id), bill);
      setShowAddModal(false);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to save bill.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteBill(bill: RawMaterialBill) {
    try {
      await updateDoc(doc(getDb(), "raw_material_bills", bill.id), {
        status: "deleted",
        deletedAt: Date.now(),
      });
      setDeletingBill(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to archive bill.");
    }
  }

  async function handleRestoreBill(bill: RawMaterialBill) {
    try {
      await updateDoc(doc(getDb(), "raw_material_bills", bill.id), {
        status: "active",
        deletedAt: null,
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to restore bill.");
    }
  }

  async function handleHideBill(bill: RawMaterialBill) {
    try {
      await updateDoc(doc(getDb(), "raw_material_bills", bill.id), {
        hidden: true,
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to hide bill.");
    }
  }

  async function handleUnhideBill(bill: RawMaterialBill) {
    try {
      await updateDoc(doc(getDb(), "raw_material_bills", bill.id), {
        hidden: false,
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to unhide bill.");
    }
  }

  function openCompanyDetail(nameOrCompany: string | RawMaterialCompany) {
    if (typeof nameOrCompany !== "string") {
      setDetailCompany(nameOrCompany);
      return;
    }
    const name = nameOrCompany.trim();
    if (!name) return;
    const found = companies.find((c) => normCompany(c.name) === normCompany(name));
    setDetailCompany(found || { id: "", name, createdAt: 0 });
  }

  async function handleBulkHide() {
    const ids = selection.selectedIds;
    if (ids.length === 0) return;
    if (!confirm(`Hide ${ids.length} selected bill${ids.length === 1 ? "" : "s"}?`)) return;
    setBulkBusy(true);
    try {
      for (const id of ids) {
        await updateDoc(doc(getDb(), "raw_material_bills", id), { hidden: true });
      }
      selection.clear();
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to hide selected bills.");
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleBulkArchive() {
    const ids = selection.selectedIds;
    if (ids.length === 0) return;
    if (
      !confirm(
        `Archive ${ids.length} selected bill${ids.length === 1 ? "" : "s"}? They move to History.`
      )
    ) {
      return;
    }
    setBulkBusy(true);
    try {
      const now = Date.now();
      for (const id of ids) {
        await updateDoc(doc(getDb(), "raw_material_bills", id), {
          status: "deleted",
          deletedAt: now,
        });
      }
      selection.clear();
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to archive selected bills.");
    } finally {
      setBulkBusy(false);
    }
  }

  async function handlePermanentDelete(bill: RawMaterialBill) {
    try {
      const { deleteDoc } = await import("firebase/firestore");
      await deleteDoc(doc(getDb(), "raw_material_bills", bill.id));
      setPermDeleteBill(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete bill.");
    }
  }

  async function handleUpdateBill(
    billId: string,
    partial: Omit<RawMaterialBill, "id" | "createdAt" | "createdBy">
  ) {
    setSaving(true);
    try {
      await updateDoc(doc(getDb(), "raw_material_bills", billId), {
        billNo: partial.billNo,
        date: partial.date,
        companyName: partial.companyName ?? "",
        kaarigers: partial.kaarigers,
        grandTotalQuantity: partial.grandTotalQuantity,
        grandTotalAmount: partial.grandTotalAmount,
      });
      setEditBill(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to update bill.");
    } finally {
      setSaving(false);
    }
  }

  async function handlePayCompany(payload: {
    companyId: string;
    companyName: string;
    amount: number;
    date: string;
    remarks: string;
  }) {
    setSaving(true);
    try {
      const id = uuid();
      const payment: RawMaterialPayment = {
        id,
        companyId: payload.companyId,
        companyName: payload.companyName,
        amount: payload.amount,
        date: payload.date,
        remarks: payload.remarks || "",
        createdAt: Date.now(),
        createdBy: session?.name || "Admin",
      };
      await setDoc(doc(getDb(), "raw_material_payments", id), payment);
      setShowPayModal(false);
      setPayPrefillCompanyId(undefined);
      if (!detailCompany) setTab("transactions");
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to save payment.");
    } finally {
      setSaving(false);
    }
  }

  async function handleAdjustOutstanding(payload: {
    companyId: string;
    companyName: string;
    amount: number;
    type: BalanceAdjustmentType;
    date: string;
    reason: string;
  }) {
    setSaving(true);
    try {
      const id = uuid();
      const payment: RawMaterialPayment = {
        id,
        companyId: payload.companyId,
        companyName: payload.companyName,
        amount: payload.amount,
        date: payload.date,
        remarks: payload.reason,
        createdAt: Date.now(),
        createdBy: session?.name || "Admin",
        adjustmentType: payload.type,
      };
      await setDoc(doc(getDb(), "raw_material_payments", id), payment);
      setShowAdjustModal(false);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to save adjustment.");
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdatePayment(payload: {
    companyId: string;
    companyName: string;
    amount: number;
    date: string;
    remarks: string;
  }) {
    if (!editPayment) return;
    setSaving(true);
    try {
      await updateDoc(doc(getDb(), "raw_material_payments", editPayment.id), {
        companyId: payload.companyId,
        companyName: payload.companyName,
        amount: payload.amount,
        date: payload.date,
        remarks: payload.remarks || "",
        updatedAt: Date.now(),
      });
      setEditPayment(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to update payment.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeletePayment(payment: RawMaterialPayment) {
    try {
      await deleteDoc(doc(getDb(), "raw_material_payments", payment.id));
      setDeletePayment(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete payment.");
    }
  }

  return (
    <div className="stagger space-y-5">
      <PageToolbar
        title="Raw Material"
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setShowPayModal(true)}
            >
              <Banknote size={15} />
              Pay
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setShowCompaniesModal(true)}
            >
              <Building2 size={15} />
              Companies
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setShowAddModal(true)}
            >
              <Plus size={15} />
              Add Raw Material
            </button>
          </>
        }
      >
        <p className="section-sub">
          {activeStats.bills} bill{activeStats.bills !== 1 ? "s" : ""} ·{" "}
          {activeStats.qty.toLocaleString("en-IN")} pcs · {rupee(activeStats.amount)}
        </p>
      </PageToolbar>

      {/* Stats */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="stat-card">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--jade-soft)]">
              <FileText className="h-5 w-5 text-[var(--jade-deep)]" />
            </div>
            <div>
              <p className="stat-card-label">Active Bills</p>
              <p className="stat-card-value">{activeStats.bills}</p>
            </div>
          </div>
        </div>
        <div className="stat-card">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--bronze-soft)]">
              <Package className="h-5 w-5 text-[#8a6a35]" />
            </div>
            <div>
              <p className="stat-card-label">Total Pieces</p>
              <p className="stat-card-value">{activeStats.qty.toLocaleString("en-IN")} pcs</p>
            </div>
          </div>
        </div>
        <div className="stat-card">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--jade-soft)]">
              <Clock className="h-5 w-5 text-[var(--jade-deep)]" />
            </div>
            <div>
              <p className="stat-card-label">Total Amount</p>
              <p className="stat-card-value">{rupee(activeStats.amount)}</p>
            </div>
          </div>
        </div>
        <div className="stat-card">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50">
              <Banknote className="h-5 w-5 text-amber-800" />
            </div>
            <div>
              <p className="stat-card-label">Outstanding</p>
              <p className="stat-card-value">{rupee(totalOutstanding)}</p>
            </div>
          </div>
        </div>
      </div>

      {detailCompany ? (
        <CompanyDetailView
          company={detailCompany}
          bills={bills}
          payments={payments}
          onBack={() => setDetailCompany(null)}
          onViewBill={setViewBill}
          onPay={() => {
            setPayPrefillCompanyId(detailCompany.id || undefined);
            setShowPayModal(true);
          }}
          onAdjust={() => setShowAdjustModal(true)}
          onEditPayment={setEditPayment}
          onDeletePayment={setDeletePayment}
        />
      ) : (
      <>
      {/* Tab switcher */}
      <div className="flex flex-wrap gap-1 rounded-2xl border border-[var(--border)] bg-[var(--surface-raised)] p-1">
        <button
          type="button"
          onClick={() => {
            setTab("active");
            selection.clear();
          }}
          className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold transition ${
            tab === "active"
              ? "bg-[var(--jade-deep)] text-white shadow-sm"
              : "text-[var(--text-muted)] hover:text-[var(--text)]"
          }`}
        >
          <FileText size={14} />
          Raw Material
          {activeBills.length > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                tab === "active" ? "bg-white/20 text-white" : "bg-[var(--jade-soft)] text-[var(--jade-deep)]"
              }`}
            >
              {activeBills.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            setTab("hidden");
            selection.clear();
          }}
          className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold transition ${
            tab === "hidden"
              ? "bg-[var(--jade-deep)] text-white shadow-sm"
              : "text-[var(--text-muted)] hover:text-[var(--text)]"
          }`}
        >
          <EyeOff size={14} />
          Hidden
          {hiddenBills.length > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                tab === "hidden" ? "bg-white/20 text-white" : "bg-slate-200 text-slate-700"
              }`}
            >
              {hiddenBills.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            setTab("transactions");
            selection.clear();
          }}
          className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold transition ${
            tab === "transactions"
              ? "bg-[var(--jade-deep)] text-white shadow-sm"
              : "text-[var(--text-muted)] hover:text-[var(--text)]"
          }`}
        >
          <Banknote size={14} />
          Transactions
          {payments.length > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                tab === "transactions" ? "bg-white/20 text-white" : "bg-amber-100 text-amber-900"
              }`}
            >
              {payments.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            setTab("history");
            selection.clear();
          }}
          className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold transition ${
            tab === "history"
              ? "bg-[var(--jade-deep)] text-white shadow-sm"
              : "text-[var(--text-muted)] hover:text-[var(--text)]"
          }`}
        >
          <History size={14} />
          History
          {historyBills.length > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                tab === "history" ? "bg-white/20 text-white" : "bg-red-100 text-danger"
              }`}
            >
              {historyBills.length}
            </span>
          )}
        </button>
      </div>

      {/* Search */}
      <AdminSearchWithDateFilter
        search={search}
        onSearchChange={setSearch}
        dateFrom={dateFrom}
        dateTo={dateTo}
        onDateFromChange={setDateFrom}
        onDateToChange={setDateTo}
        placeholder={
          tab === "transactions"
            ? "Search company, amount, remarks, date (dd/mm/yy)…"
            : "Search bill no., company, kaariger, material, date (dd/mm/yy)…"
        }
      />

      {/* Active bills — single unified table (no duplicate card view) */}
      {tab === "active" && (
        <>
          <BulkSelectBar
            selectedCount={selection.selectedCount}
            totalVisible={visibleActiveIds.length}
            allVisibleSelected={selection.allVisibleSelected}
            someVisibleSelected={selection.someVisibleSelected}
            onToggleAll={selection.toggleAllVisible}
            onClear={selection.clear}
            onDelete={() => void handleBulkArchive()}
            deleting={bulkBusy}
            noun="bill"
            extraActions={
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleBulkHide()}
                disabled={bulkBusy}
              >
                <EyeOff className="h-3.5 w-3.5" />
                {bulkBusy ? "Working…" : `Hide ${selection.selectedCount}`}
              </button>
            }
          />
        <div className="data-table-wrap">
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="w-10">
                    <SelectCheckbox
                      checked={selection.allVisibleSelected}
                      onChange={selection.toggleAllVisible}
                      label="Select all bills"
                    />
                  </th>
                  <th>Bill No.</th>
                  <th>Date</th>
                  <th>Company</th>
                  <th>Kaarigers</th>
                  <th>Total Qty</th>
                  <th>Total Amount</th>
                  <th>Status</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {activeBills.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-12 text-center text-sm text-[var(--text-muted)]">
                      {search ? "No bills match your search." : "No raw material bills yet. Click \"+ Add Raw Material\" to create one."}
                    </td>
                  </tr>
                ) : (
                  activeBills.map((bill) => (
                    <Fragment key={bill.id}>
                      <tr
                        className={`cursor-pointer hover:bg-[var(--surface-mist)] ${
                          selection.isSelected(bill.id) ? "bg-jade-soft/30" : ""
                        }`}
                        onClick={() =>
                          setExpandedBills((prev) => {
                            const next = new Set(prev);
                            if (next.has(bill.id)) next.delete(bill.id);
                            else next.add(bill.id);
                            return next;
                          })
                        }
                      >
                        <td>
                          <SelectCheckbox
                            checked={selection.isSelected(bill.id)}
                            onChange={() => selection.toggle(bill.id)}
                            label={`Select bill ${bill.billNo}`}
                          />
                        </td>
                        <td>
                          <div className="flex items-center gap-2">
                            {expandedBills.has(bill.id) ? (
                              <ChevronUp size={14} className="text-[var(--text-muted)]" />
                            ) : (
                              <ChevronDown size={14} className="text-[var(--text-muted)]" />
                            )}
                            <span className="font-semibold">#{bill.billNo}</span>
                          </div>
                        </td>
                        <td className="text-[var(--text-muted)]">{fmtDate(bill.date)}</td>
                        <td>
                          {bill.companyName ? (
                            <button
                              type="button"
                              className="font-medium text-[var(--jade-deep)] underline-offset-2 hover:underline"
                              onClick={(e) => {
                                e.stopPropagation();
                                openCompanyDetail(bill.companyName!);
                              }}
                            >
                              {bill.companyName}
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>{bill.kaarigers.length}</td>
                        <td className="font-semibold">
                          {bill.grandTotalQuantity.toLocaleString("en-IN")} pcs
                        </td>
                        <td className="font-bold text-[var(--jade-deep)]">
                          {rupee(bill.grandTotalAmount)}
                        </td>
                        <td>
                          <span className="badge badge-success">Active</span>
                        </td>
                        <td className="text-right">
                          <div className="inline-flex gap-1">
                            <button
                              type="button"
                              className="btn-icon !h-8 !w-8"
                              title="View"
                              onClick={(e) => { e.stopPropagation(); setViewBill(bill); }}
                            >
                              <FileText size={14} />
                            </button>
                            <button
                              type="button"
                              className="btn-icon !h-8 !w-8"
                              title="Edit"
                              onClick={(e) => { e.stopPropagation(); setEditBill(bill); }}
                            >
                              <Pencil size={14} />
                            </button>
                            <button
                              type="button"
                              className="btn-icon !h-8 !w-8"
                              title="Hide"
                              onClick={(e) => { e.stopPropagation(); handleHideBill(bill); }}
                            >
                              <EyeOff size={14} />
                            </button>
                            <button
                              type="button"
                              className="btn-icon !h-8 !w-8 hover:!border-danger hover:!bg-red-50 hover:!text-danger"
                              title="Archive"
                              onClick={(e) => { e.stopPropagation(); setDeletingBill(bill); }}
                            >
                              <Archive size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>

                      {/* Expanded kaariger rows */}
                      {expandedBills.has(bill.id) &&
                        bill.kaarigers.map((k, ki) => (
                          <tr key={`${bill.id}-k${ki}`} className="bg-[var(--jade-soft)]/30 text-sm">
                            <td />
                            <td className="pl-8 text-[var(--text-muted)]">└ {k.kaarigerName}</td>
                            <td className="text-[var(--text-muted)]">{k.materialName}</td>
                            <td />
                            <td className="text-[var(--text-muted)]">{rupee(k.ratePerPiece)}/pc</td>
                            <td className="font-medium">{k.totalQuantity.toLocaleString("en-IN")} pcs</td>
                            <td className="font-medium text-[var(--jade-deep)]">{rupee(k.totalAmount)}</td>
                            <td>
                              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                k.adjustmentStatus === "adjusted"
                                  ? "bg-blue-100 text-blue-700"
                                  : "bg-amber-100 text-amber-700"
                              }`}>
                                {k.adjustmentStatus === "adjusted" ? "Adjusted" : "Pending"}
                              </span>
                            </td>
                            <td />
                          </tr>
                        ))}
                    </Fragment>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
        </>
      )}

      {/* Hidden bills — unhide from here */}
      {tab === "hidden" && (
        <div className="data-table-wrap">
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Bill No.</th>
                  <th>Date</th>
                  <th>Company</th>
                  <th>Kaarigers</th>
                  <th>Total Qty</th>
                  <th>Total Amount</th>
                  <th>Status</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {hiddenBills.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-sm text-[var(--text-muted)]">
                      {search || dateFrom || dateTo
                        ? "No hidden bills match your search."
                        : "No hidden bills. Use Hide on a bill to move it here."}
                    </td>
                  </tr>
                ) : (
                  hiddenBills.map((bill) => (
                    <tr key={bill.id} className="opacity-90">
                      <td>
                        <span className="font-semibold">#{bill.billNo}</span>
                      </td>
                      <td className="text-[var(--text-muted)]">{fmtDate(bill.date)}</td>
                      <td>
                        {bill.companyName ? (
                          <button
                            type="button"
                            className="font-medium text-[var(--jade-deep)] underline-offset-2 hover:underline"
                            onClick={() => openCompanyDetail(bill.companyName!)}
                          >
                            {bill.companyName}
                          </button>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>{bill.kaarigers.length}</td>
                      <td className="font-semibold">
                        {bill.grandTotalQuantity.toLocaleString("en-IN")} pcs
                      </td>
                      <td className="font-bold text-[var(--jade-deep)]">
                        {rupee(bill.grandTotalAmount)}
                      </td>
                      <td>
                        <span className="badge badge-success">Hidden</span>
                      </td>
                      <td className="text-right">
                        <div className="inline-flex gap-1">
                          <button
                            type="button"
                            className="btn-icon !h-8 !w-8"
                            title="View"
                            onClick={() => setViewBill(bill)}
                          >
                            <FileText size={14} />
                          </button>
                          <button
                            type="button"
                            className="btn-icon !h-8 !w-8"
                            title="Unhide"
                            onClick={() => handleUnhideBill(bill)}
                          >
                            <Eye size={14} />
                          </button>
                          <button
                            type="button"
                            className="btn-icon !h-8 !w-8 hover:!border-danger hover:!bg-red-50 hover:!text-danger"
                            title="Archive"
                            onClick={() => setDeletingBill(bill)}
                          >
                            <Archive size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Company payment transactions */}
      {tab === "transactions" && (
        <div className="space-y-4">
          {companies.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {companies.map((c) => {
                const due = companyOutstanding(bills, payments, c);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => openCompanyDetail(c)}
                    className="flex items-center justify-between rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-3 text-left transition hover:border-[var(--jade)] hover:shadow-sm"
                  >
                    <div>
                      <p className="text-sm font-semibold">{c.name}</p>
                      <p className="text-xs text-[var(--text-muted)]">
                        Billed {rupee(companyBilledTotal(bills, c.name))} · Paid{" "}
                        {rupee(companyPaidTotal(payments, c))}
                      </p>
                      <p className="mt-0.5 text-[10px] font-medium text-[var(--jade-deep)]">
                        Tap for bills &amp; transactions
                      </p>
                    </div>
                    <p
                      className={`text-sm font-bold ${
                        due > 0 ? "text-danger" : "text-[var(--jade-deep)]"
                      }`}
                    >
                      {rupee(due)}
                    </p>
                  </button>
                );
              })}
            </div>
          )}

          <div className="data-table-wrap">
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Company</th>
                    <th>Type</th>
                    <th>Amount</th>
                    <th>Remarks</th>
                    <th>By</th>
                    <th className="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPayments.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-sm text-[var(--text-muted)]">
                        {search || dateFrom || dateTo
                          ? "No payments match your search."
                          : "No payments yet. Tap Pay to record a company payment."}
                      </td>
                    </tr>
                  ) : (
                    filteredPayments.map((p) => {
                      const isAdj = isRawMaterialAdjustment(p);
                      const amountClass =
                        isAdj && p.adjustmentType === "increase"
                          ? "text-danger"
                          : "text-[var(--jade-deep)]";
                      return (
                        <tr key={p.id}>
                          <td className="text-[var(--text-muted)]">{fmtDate(p.date)}</td>
                          <td>
                            <button
                              type="button"
                              className="font-semibold text-[var(--jade-deep)] underline-offset-2 hover:underline"
                              onClick={() => openCompanyDetail(p.companyName)}
                            >
                              {p.companyName}
                            </button>
                          </td>
                          <td>
                            {isAdj && p.adjustmentType ? (
                              <span className="text-xs font-semibold">
                                {adjustmentLabel(p.adjustmentType)}
                              </span>
                            ) : (
                              <span className="text-xs font-semibold text-[var(--jade-deep)]">
                                Payment
                              </span>
                            )}
                          </td>
                          <td className={`font-bold ${amountClass}`}>
                            {isAdj && p.adjustmentType === "increase" ? "+" : ""}
                            {isAdj && p.adjustmentType === "decrease" ? "−" : ""}
                            {rupee(p.amount)}
                          </td>
                          <td className="text-[var(--text-muted)]">{p.remarks || "—"}</td>
                          <td className="text-[var(--text-muted)]">{p.createdBy || "—"}</td>
                          <td className="text-right">
                            <div className="inline-flex gap-1">
                              <button
                                type="button"
                                className="btn-icon !h-8 !w-8"
                                title="Edit"
                                onClick={() => setEditPayment(p)}
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                type="button"
                                className="btn-icon !h-8 !w-8 hover:!border-danger hover:!bg-red-50 hover:!text-danger"
                                title="Delete"
                                onClick={() => setDeletePayment(p)}
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* History bills */}
      {tab === "history" && (
        <div className="data-table-wrap">
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Bill No.</th>
                  <th>Date</th>
                  <th>Company</th>
                  <th>Archived On</th>
                  <th>Kaarigers</th>
                  <th>Total Qty</th>
                  <th>Total Amount</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {historyBills.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-sm text-[var(--text-muted)]">
                      {search ? "No archived bills match." : "No archived bills yet. Deleted bills appear here."}
                    </td>
                  </tr>
                ) : (
                  historyBills.map((bill) => (
                    <tr key={bill.id} className="opacity-75">
                      <td><span className="font-semibold">#{bill.billNo}</span></td>
                      <td className="text-[var(--text-muted)]">{fmtDate(bill.date)}</td>
                      <td>
                        {bill.companyName ? (
                          <button
                            type="button"
                            className="font-medium text-[var(--jade-deep)] underline-offset-2 hover:underline"
                            onClick={() => openCompanyDetail(bill.companyName!)}
                          >
                            {bill.companyName}
                          </button>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="text-[var(--text-muted)]">{bill.deletedAt ? fmtTs(bill.deletedAt) : "—"}</td>
                      <td>{bill.kaarigers.length}</td>
                      <td>{bill.grandTotalQuantity.toLocaleString("en-IN")} pcs</td>
                      <td className="font-bold text-[var(--text-muted)]">{rupee(bill.grandTotalAmount)}</td>
                      <td className="text-right">
                        <div className="inline-flex gap-1">
                          <button type="button" className="btn-icon !h-8 !w-8" title="View" onClick={() => setViewBill(bill)}>
                            <FileText size={14} />
                          </button>
                          <button type="button" className="btn-icon !h-8 !w-8" title="Restore" onClick={() => handleRestoreBill(bill)}>
                            <RotateCcw size={14} />
                          </button>
                          <button type="button" className="btn-icon !h-8 !w-8 hover:!border-danger hover:!bg-red-50 hover:!text-danger" title="Delete Forever" onClick={() => setPermDeleteBill(bill)}>
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      </>
      )}

      {/* Modals */}
      {showCompaniesModal && (
        <CompaniesManageModal
          companies={companies}
          onClose={() => setShowCompaniesModal(false)}
        />
      )}

      {showPayModal && (
        <PayCompanyModal
          companies={companies}
          bills={bills}
          payments={payments}
          saving={saving}
          initialCompanyId={payPrefillCompanyId}
          onClose={() => {
            setShowPayModal(false);
            setPayPrefillCompanyId(undefined);
          }}
          onPay={handlePayCompany}
        />
      )}

      {showAdjustModal && detailCompany && (
        <AdjustOutstandingModal
          company={detailCompany}
          bills={bills}
          payments={payments}
          saving={saving}
          onClose={() => setShowAdjustModal(false)}
          onAdjust={handleAdjustOutstanding}
        />
      )}

      {editPayment && (
        <EditPaymentModal
          payment={editPayment}
          companies={companies}
          saving={saving}
          onClose={() => setEditPayment(null)}
          onSave={handleUpdatePayment}
        />
      )}

      {deletePayment && (
        <>
          <div
            className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm"
            onClick={() => setDeletePayment(null)}
          />
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div
              className="w-full max-w-sm overflow-hidden rounded-2xl bg-[var(--surface-raised)] shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-4 p-5">
                <h3 className="font-display text-lg font-bold">
                  {isRawMaterialAdjustment(deletePayment)
                    ? "Delete adjustment?"
                    : "Delete payment?"}
                </h3>
                <p className="text-sm text-[var(--text-muted)]">
                  {isRawMaterialAdjustment(deletePayment) ? (
                    <>
                      Remove {rupee(deletePayment.amount)}{" "}
                      {deletePayment.adjustmentType === "increase" ? "increase" : "decrease"} for{" "}
                      <strong>{deletePayment.companyName}</strong> on{" "}
                      {fmtDate(deletePayment.date)}? Outstanding will reverse.
                    </>
                  ) : (
                    <>
                      Remove {rupee(deletePayment.amount)} paid to{" "}
                      <strong>{deletePayment.companyName}</strong> on{" "}
                      {fmtDate(deletePayment.date)}? Outstanding will increase again.
                    </>
                  )}
                </p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setDeletePayment(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary bg-danger hover:bg-danger/90"
                    onClick={() => handleDeletePayment(deletePayment)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {showAddModal && (
        <AddBillModal
          onClose={() => setShowAddModal(false)}
          onSave={handleSaveBill}
          saving={saving}
          kaarigers={kaarigers}
          companies={companies}
        />
      )}

      {editBill && (
        <AddBillModal
          onClose={() => setEditBill(null)}
          onSave={(partial) => handleUpdateBill(editBill.id, partial)}
          saving={saving}
          kaarigers={kaarigers}
          companies={companies}
          initialBill={editBill}
        />
      )}

      {viewBill && (
        <BillDetailModal bill={viewBill} onClose={() => setViewBill(null)} />
      )}

      {deletingBill && (
        <DeleteConfirmModal
          bill={deletingBill}
          onConfirm={() => handleDeleteBill(deletingBill)}
          onClose={() => setDeletingBill(null)}
        />
      )}

      {permDeleteBill && (
        <PermanentDeleteModal
          bill={permDeleteBill}
          onConfirm={() => handlePermanentDelete(permDeleteBill)}
          onClose={() => setPermDeleteBill(null)}
        />
      )}
    </div>
  );
}
