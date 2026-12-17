import React, { useEffect, useState } from "react";
import api, { apiError, fmtDate, peso } from "@/lib/api";
import { Card, Empty } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import ProductSearchSelect from "@/components/ProductSearchSelect";
import { toast } from "sonner";

const blankFilters = { q: "", source: "all", start: "", end: "" };
const inputClass = "block w-full rounded-lg border border-slate-300 bg-white p-2 text-sm";
const labels = { product_id: "Product", supplier_id: "Supplier", invoice_reference: "Invoice",
  quantity: "Received quantity", unit_cost: "Unit cost", lot_number: "Batch", expiry_date: "Expiry" };

export default function GoodsReceivingHistory({ store, products, suppliers }) {
  const [filters, setFilters] = useState(blankFilters);
  const [applied, setApplied] = useState(blankFilters);
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ rows: [], has_more: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const productName = (id) => products.find((p) => p.id === id)?.name || id || "—";
  const supplierName = (id) => suppliers.find((s) => s.id === id)?.company || id || "Not recorded";
  const showValue = (key, value) => key === "product_id" ? productName(value) :
    key === "supplier_id" ? supplierName(value) : key === "unit_cost" && value != null ? peso(value) : String(value ?? "—") || "—";

  useEffect(() => {
    let current = true;
    setLoading(true); setError(""); setData({ rows: [], has_more: false });
    const params = { store_id: store, page, ...Object.fromEntries(Object.entries(applied).filter(([, value]) => value !== "")) };
    api.get("/inventory/receiving-history", { params }).then(({ data }) => {
      if (current) setData(data);
    }).catch((err) => { if (current) setError(apiError(err.response?.data?.detail)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [store, applied, page, refresh]);
  const search = (event) => { event.preventDefault(); setPage(1); setApplied({ ...filters }); };
  const field = (key) => ({ value: filters[key], onChange: (event) => setFilters((old) => ({ ...old, [key]: event.target.value })) });

  return <Card className="p-4 space-y-4">
    <div>
      <h2 className="text-lg font-bold">Goods Receiving History</h2>
      <p className="text-sm text-slate-600">Posted manual and purchase order receipts. Original entries are preserved. Corrections affecting stock, lots, cost, supplier or PO balances are applied during offline maintenance.</p>
    </div>
    <form onSubmit={search} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 items-end">
      <label className="text-xs font-semibold">Search<input className={inputClass} placeholder="Product, GRN, PO, invoice, supplier" {...field("q")} /></label>
      <label className="text-xs font-semibold">Source<select className={inputClass} {...field("source")}><option value="all">All receipts</option><option value="manual">Manual receiving</option><option value="po">Purchase orders</option></select></label>
      <label className="text-xs font-semibold">From<input type="date" className={inputClass} {...field("start")} /></label>
      <label className="text-xs font-semibold">To<input type="date" className={inputClass} {...field("end")} /></label>
      <Button type="submit" disabled={loading}>Search</Button>
    </form>
    {error && <p role="alert" className="text-red-700">{error} <Button variant="outline" onClick={() => setRefresh((n) => n + 1)}>Retry</Button></p>}
    {loading && <p role="status">Loading receiving history…</p>}
    {!loading && !error && !data.rows.length && <Empty text="No posted receipt lines match these filters." />}
    {!loading && !error && data.rows.length > 0 && <div className="overflow-x-auto"><table className="w-full min-w-[1100px] text-sm">
      <thead className="bg-slate-50 text-left text-xs uppercase"><tr>{["Received / Reference", "Product / Supplier", "Posted Qty / Cost", "Corrected receipt", "Batch / Expiry", "Status / Actions"].map((title) => <th key={title} className="p-3">{title}</th>)}</tr></thead>
      <tbody>{data.rows.map((row) => {
        const original = row.original, effective = row.effective;
        return <tr key={row.source + ":" + row.id} className="border-t align-top">
          <td className="p-3"><div className="font-semibold">{row.receipt_no || "Reference unavailable"}</div><div>{row.source === "po" ? "PO " + row.po_number : "Manual"}</div><div>{fmtDate(row.received_at)}</div><div className="text-xs text-slate-500">{row.received_by}</div></td>
          <td className="p-3"><div className="font-semibold">{productName(original.product_id)}</div><div>{supplierName(original.supplier_id)}</div>{!original.supplier_id && row.current_lot?.supplier_id && <div className="text-xs text-slate-500">Current lot supplier: {supplierName(row.current_lot.supplier_id)}</div>}</td>
          <td className="p-3">{original.quantity} × {original.unit_cost == null ? "—" : peso(original.unit_cost)}<div className="text-xs">Invoice: {original.invoice_reference || "Not recorded"}</div></td>
          <td className="p-3">{row.revision ? <><div>{productName(effective.product_id)}</div><div>{effective.quantity} × {peso(effective.unit_cost)}</div><div>{supplierName(effective.supplier_id)}</div><div>Invoice: {effective.invoice_reference || "—"}</div><div>Batch: {effective.lot_number || "—"} · Expiry: {effective.expiry_date || "—"}</div></> : "—"}
            {!!row.cost_corrections?.length && <div className="text-xs text-amber-800">Prior cost-only correction exists; editing is blocked until reconciled.</div>}
          </td>
          <td className="p-3">{original.lot_number || "Not recorded"}<div>{original.expiry_date || "—"}</div>{row.current_lot && <div className="mt-1 text-xs text-slate-500">Current lot: {row.current_lot.lot_number || "—"} · {row.current_lot.expiry_date || "—"} · {row.current_lot.quantity} remaining</div>}</td>
          <td className="p-3 space-y-2">
            <div className={row.pending_reconciliation ? "font-semibold text-amber-800" : "text-slate-600"}>{row.pending_reconciliation ? "Pending reconciliation — stock unchanged" : row.receipt_reconciliation ? "Reconciled" : row.revision ? "Receipt metadata corrected" : "Posted"}</div>
            <Button size="sm" variant="outline" disabled={!!row.cost_corrections?.length || !!row.receipt_reconciliation} onClick={() => setEditing(row)}>Edit / Correct Receipt</Button>
            {row.pending_reconciliation && <details className="text-xs"><summary className="cursor-pointer">Offline reconciliation details</summary><div>Source: {row.source}</div><div className="break-all">Receipt ID: {row.id}</div><div>Revision: {row.revision}</div><div>Close all shifts and saved tickets; run the maintenance preview and apply on the server.</div></details>}
            {row.receipt_reconciliation && <div className="text-xs text-teal-800">Applied {fmtDate(row.receipt_reconciliation.completed_at)}. Quantity delta: {row.receipt_reconciliation.quantity_delta}. {row.receipt_reconciliation.sales_cost_review_needed && "Historical sales cost review required."} {row.receipt_reconciliation.po_supplier_review_needed && "PO supplier review required."} Further edits require manual review.</div>}
            {!!row.revision && <details className="text-xs"><summary className="cursor-pointer">Correction history ({row.revision})</summary>{row.receipt_corrections.map((entry) => <div key={entry.id} className="mt-2 border-t pt-2"><b>{fmtDate(entry.created_at)} · {entry.user_name}</b><div>{entry.reason}</div>{entry.changed_fields.map((key) => <div key={key}>{labels[key]}: {showValue(key, entry.before[key])} → {showValue(key, entry.after[key])}</div>)}{entry.void_requested && <div>{entry.reconciliation ? "Void applied" : "Void requested — not reversed"}</div>}</div>)}</details>}
          </td>
        </tr>;
      })}</tbody>
    </table></div>}
    <div className="flex gap-2 items-center"><Button variant="outline" disabled={loading || page === 1} onClick={() => setPage((n) => n - 1)}>Previous</Button><span className="text-sm">Page {page}</span><Button variant="outline" disabled={loading || !data.has_more} onClick={() => setPage((n) => n + 1)}>Next</Button></div>
    {editing && <CorrectionDialog key={editing.source + editing.id} row={editing} products={products} suppliers={suppliers}
      onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setRefresh((n) => n + 1); }} />}
  </Card>;
}

function CorrectionDialog({ row, products, suppliers, onClose, onSaved }) {
  const [form, setForm] = useState({ ...row.effective, supplier_id: row.effective.supplier_id || "", expiry_date: row.effective.expiry_date || "", lot_number: row.effective.lot_number || "", invoice_reference: row.effective.invoice_reference || "", reason: "" });
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const set = (key, value) => { setReview(false); setForm((old) => ({ ...old, [key]: value })); };
  const field = (key) => ({ value: form[key] ?? "", disabled: busy, onChange: (event) => set(key, event.target.value) });
  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (!review) { setReview(true); return; }
    setBusy(true); setError("");
    try {
      const { data } = await api.post("/inventory/receiving-history/" + row.source + "/" + row.id + "/corrections", {
        ...form, supplier_id: form.supplier_id || null, expiry_date: form.expiry_date || null,
        expected_revision: row.revision,
      });
      toast.success(data.pending_reconciliation ? "Correction recorded — stock reconciliation pending" : "Receipt metadata corrected");
      onSaved();
    } catch (err) { setError(apiError(err.response?.data?.detail)); setReview(false); }
    finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
      <DialogHeader><DialogTitle>Edit / Correct Receipt</DialogTitle></DialogHeader>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm">Receipt {row.receipt_no || row.id} · Posted {row.original.quantity} units at {peso(row.original.unit_cost)}.</p>
        <label className="block text-sm">Correct product</label><ProductSearchSelect products={products.filter((p) => p.product_type !== "PROMO" && p.track_inventory !== false)} value={form.product_id} onChange={(id) => { if (!busy) set("product_id", id); }} testId="correct-receipt-product" />
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">Supplier<select className={inputClass} {...field("supplier_id")}><option value="">Not recorded</option>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.company}</option>)}</select></label>
          <label className="text-sm">Invoice reference<input className={inputClass} maxLength={120} {...field("invoice_reference")} /></label>
          <label className="text-sm">Correct originally received quantity<input className={inputClass} type="number" min="0" step="0.01" required {...field("quantity")} /></label>
          <label className="text-sm">Correct unit cost<input className={inputClass} type="number" min="0" step="0.01" required {...field("unit_cost")} /></label>
          <label className="text-sm">Batch number<input className={inputClass} maxLength={120} {...field("lot_number")} /></label>
          <label className="text-sm">Expiry date<input className={inputClass} type="date" {...field("expiry_date")} /></label>
        </div>
        <label className="block text-sm">Reason (required)<textarea className={inputClass} maxLength={500} required {...field("reason")} /></label>
        <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Original receipt and audit history are preserved. Quantity zero requests a void; it does not reverse stock. Inventory-affecting changes are recorded as pending reconciliation. The offline maintenance tool applies eligible stock, lot, product cost and PO changes after validation. Historical sales are never rewritten.</p>
        {review && <p className="text-sm font-semibold">Confirm the corrected receipt information and reason. A permanent correction entry will be recorded.</p>}
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy || !form.product_id || !form.reason.trim()}>{busy ? "Saving…" : review ? "Confirm & Save Correction" : "Review Correction"}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
