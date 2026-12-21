import { InlineText, InlineNumber, InlineChoice } from "@/components/ProductInlineFields";
import ColumnCustomizer from "@/components/ColumnCustomizer";
import React, { useEffect, useState, useMemo, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import api, { peso, apiError } from "@/lib/api";
import { PageHeader, Card, Empty } from "@/components/kit";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Plus, Search, Pencil, Upload, FileDown, Tags, Trash2, Loader2, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { matchesSearchTerms } from "@/lib/utils";
import { sortTableRows } from "@/lib/utils";
import SortableHeader from "@/components/SortableHeader";
import { useAuth } from "@/context/AuthContext";
import { ACTIVE_STORES } from "@/lib/stores";
import { productCost, productMargin } from "@/lib/productMargin";

const empty = {
  name: "", generic_name: "", brand: "", category_id: "", supplier_id: "", sku: "", barcode: "",
  strength: "", dosage_form: "", pack_size: "", rx_classification: "OTC", uom: "piece", purchase_uom: "box",
  conversion_factor: 100, acquisition_cost: 0, average_cost: 0, price: 0, reorder_level: 20, reorder_qty: 100,
  max_stock: 500, track_inventory: true, track_lots: true, track_expiry: true, tax_mode: "VAT",
  vat_inclusive: true, discount_eligible: true, shelf_code: "", storage: "", refrigerated: false, controlled: false, active: true,
  product_type: "REGULAR", open_price: false, components: [],
};

const PRODUCT_COLUMNS = Object.fromEntries([
  ["name", "Product"], ["sku", "SKU"], ["barcode", "Barcode"],
  ["category", "Category"], ["price", "Price", true], ["cost", "Cost", true],
  ["margin", "Margin", true], ["stock", "On Hand", true],
  ["consumption", "Average Consumption", true],
  ["stock_value", "Inventory Value", true], ["generic_name", "Generic Name"],
  ["brand", "Brand"], ["strength", "Strength"], ["dosage_form", "Dosage Form"],
  ["pack_size", "Pack Size"], ["rx_classification", "RX Class"], ["tax_mode", "Tax Mode"],
  ["shelf_code", "Shelf Location"], ["supplier", "Supplier"],
  ["reorder_level", "Reorder Level", true], ["reorder_qty", "Reorder Quantity", true],
  ["latest_cost", "Last Cost", true], ["product_type", "Product Type"],
  ["track_inventory", "Track Inventory"], ["track_lots", "Track Lots"],
  ["track_expiry", "Track Expiry"], ["discount_eligible", "Discount Eligible"],
].map(([key, label, numeric]) => [key, { label, numeric }]));
const DEFAULT_PRODUCT_COLUMNS = ["name", "category", "price", "cost", "margin", "stock"];
const COST_COLUMNS = ["cost", "margin", "stock_value", "latest_cost"];
function normalizeProductColumns(value) {
  const valid = Array.isArray(value) ? [...new Set(value.filter((key) => PRODUCT_COLUMNS[key]))] : DEFAULT_PRODUCT_COLUMNS;
  return valid.includes("name") ? valid : ["name", ...valid];
}

export default function Products() {
  const { user } = useAuth();
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [columns, setColumns] = useState(DEFAULT_PRODUCT_COLUMNS);
  const [defaultColumns, setDefaultColumns] = useState(DEFAULT_PRODUCT_COLUMNS);
  const admin = ["owner", "admin"].includes(user?.role);
  const canViewCost = (user?.permissions || []).some((p) => ["*", "reports.view"].includes(p));
  const allowedColumn = (key) => canViewCost || !COST_COLUMNS.includes(key);
  const visibleColumns = columns.filter(allowedColumn);
  const showConsumption = columns.includes("consumption");
  const preferenceKey = `kdplus-product-columns:${user?.kind || "user"}:${user?.id}`;
  useEffect(() => {
    let personal;
    try { personal = JSON.parse(localStorage.getItem(preferenceKey)); } catch {}
    let cancelled = false;
    api.get("/settings").then(({ data }) => {
      if (cancelled) return;
      const defaults = normalizeProductColumns(data.product_columns || DEFAULT_PRODUCT_COLUMNS);
      setDefaultColumns(defaults);
      setColumns(normalizeProductColumns(personal || defaults));
    }).catch(() => { if (!cancelled) setColumns(normalizeProductColumns(personal || DEFAULT_PRODUCT_COLUMNS)); });
    return () => { cancelled = true; };
  }, [preferenceKey]);
  const saveColumns = (next) => {
    setColumns(next);
    try { localStorage.setItem(preferenceKey, JSON.stringify(next)); } catch {}
    setColumnsOpen(false);
  };
  const [searchParams] = useSearchParams();
  const urlQuery = searchParams.get("q") || "";
  const [products, setProducts] = useState([]);
  const financialsByProduct = useMemo(() => {
    const byId = new Map(products.map((p) => [p.id, p]));
    return new Map(products.map((p) => [p.id, { cost: productCost(p, byId), margin: productMargin(p, byId) }]));
  }, [products]);
  const productsRef = useRef(products);
  const productUpdates = useRef({});
  useEffect(() => { productsRef.current = products; }, [products]);
  const [categories, setCategories] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [store, setStore] = useState("store_main");
  const [levels, setLevels] = useState([]);
  const [q, setQ] = useState(urlQuery);
  const [cat, setCat] = useState("all");
  const [stockFilter, setStockFilter] = useState("all");
  const [consumptionBasis, setConsumptionBasis] = useState("daily");
  const [consumption, setConsumption] = useState(null);
  const [consumptionState, setConsumptionState] = useState("loading");
  useEffect(() => {
    if (!showConsumption) { setConsumptionState("idle"); return; }
    let cancelled = false;
    setConsumptionState("loading");
    api.get(`/reports/product-consumption?store_id=${encodeURIComponent(store)}`).then(({ data }) => {
      if (cancelled) return;
      setConsumption({ ...data, byProduct: Object.fromEntries(data.rows.map((r) => [r.product_id, r])) });
      setConsumptionState("ready");
    }).catch(() => { if (!cancelled) setConsumptionState("error"); });
    return () => { cancelled = true; };
  }, [store, showConsumption]);
  const chooseConsumption = (basis) => {
    if (basis !== "hidden") setConsumptionBasis(basis);
    const next = basis === "hidden" ? columns.filter((key) => key !== "consumption")
      : columns.includes("consumption") ? columns : [...columns, "consumption"];
    setColumns(next);
    try { localStorage.setItem(preferenceKey, JSON.stringify(next)); } catch {}
  };
  const [statusFilter, setStatusFilter] = useState("all");
  const [statusTarget, setStatusTarget] = useState(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [editing, setEditing] = useState(null);
  const [preparingProduct, setPreparingProduct] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [catOpen, setCatOpen] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [sort, setSort] = useState({ key: "name", direction: "asc" });
  const [page, setPage] = useState(1);
  const pageSize = 100;

  const load = () => api.get("/products?limit=10000").then((r) => { productsRef.current = r.data; setProducts(r.data); });
  const loadCats = () => api.get("/categories").then((r) => setCategories(r.data));
  const loadLevels = () => api.get("/inventory/levels", { params: { store_id: store, include_reserved: true } }).then((r) => setLevels(r.data));
  useEffect(() => {
    load();
    loadCats();
    api.get("/suppliers").then((r) => setSuppliers(r.data));
  }, []);
  useEffect(() => { loadLevels(); }, [store]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setQ(urlQuery); }, [urlQuery]);

  const canDelete = (user?.permissions || []).includes("*");
  const deleteProduct = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api.delete(`/products/${deleting.id}`);
      toast.success("Product deleted");
      setDeleting(null);
      await load();
    } catch (e) {
      toast.error(apiError(e.response?.data?.detail) || "Product could not be deleted");
    } finally { setDeleteBusy(false); }
  };
  const levelByProduct = useMemo(() => Object.fromEntries(levels.map((level) => [level.product_id, level])), [levels]);
  const canEditProducts = (user?.permissions || []).includes("*");
  const canEditStock = (user?.permissions || []).some((permission) => ["*", "inventory.adjust"].includes(permission));
  // Product PUT expects a full body. Serialize changes to each row and use the
  // latest saved product so rapid edits to different cells cannot undo each other.
  const updateProductFields = (product, changes, label) => {
    const previous = productUpdates.current[product.id] || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      try {
        const current = productsRef.current.find((item) => item.id === product.id) || product;
        const { data } = Object.keys(changes).length === 1 && "active" in changes
          ? await api.patch(`/products/${product.id}/status`, changes)
          : await api.put(`/products/${product.id}`, { ...current, ...changes });
        productsRef.current = productsRef.current.map((item) => item.id === product.id ? data : item);
        setProducts(productsRef.current);
        toast.success(`${label} updated`);
      } catch (e) {
        toast.error(apiError(e.response?.data?.detail || e.message) || "Update failed");
        throw e;
      }
    });
    productUpdates.current[product.id] = next;
    const cleanup = () => { if (productUpdates.current[product.id] === next) delete productUpdates.current[product.id]; };
    next.then(cleanup, cleanup);
    return next;
  };
  const updateTextField = (product, field, value) => {
    const text = value.trim();
    if (["name", "sku"].includes(field) && !text) {
      toast.error(`${PRODUCT_COLUMNS[field].label} cannot be blank`);
      return Promise.reject(new Error("Required field"));
    }
    return updateProductFields(product, { [field]: text }, PRODUCT_COLUMNS[field].label);
  };
  const updateProductValue = async (product, field, value) => {
    if (String(value).trim() === "") {
      toast.error("Enter an amount. Use 0 to set it to zero.");
      throw new Error("Missing amount");
    }
    const amount = Number(value);
    const wholeNumber = ["reorder_level", "reorder_qty"].includes(field);
    if (!Number.isFinite(amount) || amount < 0 || (wholeNumber && !Number.isInteger(amount))) {
      toast.error(wholeNumber ? "Enter a whole number of zero or more" : "Enter a valid amount of zero or more");
      throw new Error("Invalid amount");
    }
    const body = field === "cost"
      ? { acquisition_cost: amount, average_cost: amount, latest_cost: amount }
      : { [field]: amount };
    return updateProductFields(product, body, PRODUCT_COLUMNS[field].label);
  };
  const updateStockOnHand = async (product, value) => {
    const quantity = Number(value);
    if (String(value).trim() === "" || !Number.isFinite(quantity) || quantity < 0 || !Number.isInteger(quantity)) {
      toast.error("Stock on hand must be a whole number of zero or more");
      throw new Error("Invalid stock quantity");
    }
    try {
      await api.post("/inventory/adjust", {
        store_id: store, reason: "correction", notes: "Edited from Products page",
        lines: [{ product_id: product.id, new_quantity: quantity }],
      });
      await loadLevels();
      toast.success(`${product.name} stock updated`);
    } catch (e) {
      toast.error(apiError(e.response?.data?.detail || e.message) || "Stock update failed");
      throw e;
    }
  };
  const updateProductCategory = async (product, selected) => {
    const categoryId = selected === "uncategorized" ? null : selected;
    if ((product.category_id || null) === categoryId) return;
    try { await updateProductFields(product, { category_id: categoryId }, "Category"); } catch {}
  };

  const catName = (id) => categories.find((c) => c.id === id)?.name || "-";
  const startNewProduct = async () => {
    setPreparingProduct(true);
    try {
      const { data } = await api.post("/products/generate-sku");
      setEditing({ ...empty, sku: data.sku });
    } catch (e) {
      // The backend still assigns an SKU on save if pre-generation fails.
      setEditing({ ...empty });
      toast.warning("SKU will be assigned when the product is saved");
    } finally { setPreparingProduct(false); }
  };
  const [exportOpen, setExportOpen] = useState(false);
  const filtered = useMemo(() => products.filter((p) => {
    if (statusFilter === "active" && p.active === false) return false;
    if (statusFilter === "inactive" && p.active !== false) return false;
    if (cat !== "all" && p.category_id !== cat) return false;
    const level = levelByProduct[p.id];
    if (stockFilter === "low" && level?.status !== "LOW") return false;
    if (stockFilter === "out" && level?.status !== "OUT") return false;
    if (!q) return true;
    return matchesSearchTerms(q, [p.name, p.generic_name, p.brand, p.sku, p.barcode, p.manufacturer]);
  }), [products, q, cat, stockFilter, statusFilter, levelByProduct]);
  const sortedProducts = useMemo(() => sortTableRows(filtered, sort, {
    category: (p) => catName(p.category_id),
    class: (p) => p.rx_classification,
    cost: (p) => financialsByProduct.get(p.id)?.cost ?? null,
    price: (p) => Number(p.price || 0),
    margin: (p) => financialsByProduct.get(p.id)?.margin ?? null,
    stock: (p) => Number(levelByProduct[p.id]?.quantity || 0),
    stock_value: (p) => Number(levelByProduct[p.id]?.stock_value || 0),
    consumption: (p) => consumptionState === "ready" ? Number(consumption?.byProduct[p.id]?.[consumptionBasis] || 0) : null,
    supplier: (p) => suppliers.find((s) => s.id === p.supplier_id)?.company || "",
    latest_cost: (p) => Number(p.latest_cost || 0),
  }), [filtered, sort, categories, suppliers, levelByProduct, consumption, consumptionState, consumptionBasis, financialsByProduct]); // eslint-disable-line react-hooks/exhaustive-deps

  const pageCount = Math.max(1, Math.ceil(sortedProducts.length / pageSize));
  const pageProducts = sortedProducts.slice((page - 1) * pageSize, page * pageSize);
  useEffect(() => { setPage(1); }, [q, cat, stockFilter, statusFilter, store, sort]);

  return (
    <div>
      <PageHeader title="Products" subtitle={`${filtered.length} matching items � ${products.length} total in catalog`}>
        <Button variant="outline" onClick={() => setColumnsOpen(true)} data-testid="product-customize-columns"><SlidersHorizontal className="w-4 h-4 mr-1" />Customize Columns</Button>
        <Button variant="outline" onClick={() => setCatOpen(true)} data-testid="manage-categories-btn"><Tags className="w-4 h-4 mr-1" />Categories</Button>
        <Button variant="outline" onClick={() => setExportOpen(true)} data-testid="export-products-btn"><FileDown className="w-4 h-4 mr-1" />Export Products</Button>
        <Button variant="outline" onClick={() => setImportOpen(true)} data-testid="import-csv-btn"><Upload className="w-4 h-4 mr-1" />Import CSV</Button>
        <Button onClick={startNewProduct} disabled={preparingProduct} data-testid="add-product-btn" className="bg-primary hover:bg-teal-800"><Plus className="w-4 h-4 mr-1" />{preparingProduct ? "Preparing." : "New Product"}</Button>
      </PageHeader>

      <Card className="p-3 mb-4 flex flex-wrap gap-3 items-center">
        <div className="relative w-full sm:min-w-[220px] sm:flex-1">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} data-testid="product-search" placeholder="Search name, generic, SKU, barcode."
            className="w-full pl-9 pr-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-full sm:w-44" data-testid="filter-product-status"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="active">Active Products</SelectItem><SelectItem value="inactive">Inactive Products</SelectItem><SelectItem value="all">All Products</SelectItem></SelectContent>
        </Select>
        <Select value={columns.includes("consumption") ? consumptionBasis : "hidden"} onValueChange={chooseConsumption}>
          <SelectTrigger className="w-full sm:w-56" aria-label="Average consumption basis" data-testid="consumption-basis"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="hidden">Hide Consumption</SelectItem><SelectItem value="daily">Consumption: Daily</SelectItem><SelectItem value="weekly">Consumption: Weekly</SelectItem><SelectItem value="monthly">Consumption: Monthly</SelectItem></SelectContent>
        </Select>
        <Select value={cat} onValueChange={setCat}>
          <SelectTrigger className="w-full sm:w-56" data-testid="filter-category"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">All Categories</SelectItem>{categories.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={stockFilter} onValueChange={setStockFilter}>
          <SelectTrigger className="w-[calc(50%-0.375rem)] sm:w-40" data-testid="filter-stock"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">All Stock</SelectItem><SelectItem value="low">Low Stock</SelectItem><SelectItem value="out">Out of Stock</SelectItem></SelectContent>
        </Select>
        <Select value={store} onValueChange={setStore}>
          <SelectTrigger className="w-[calc(50%-0.375rem)] sm:w-44" data-testid="product-store"><SelectValue /></SelectTrigger>
          <SelectContent>{ACTIVE_STORES.map((branch) => <SelectItem key={branch.id} value={branch.id}>{branch.name}</SelectItem>)}</SelectContent>
        </Select>
      </Card>

      {columns.includes("consumption") && <p className="mb-3 text-xs text-slate-500" role="status">
        Average consumption: net units sold over the last 30 completed days, including stock used by promotions.
        {consumptionState === "ready" && ` ${consumption.start_date} to ${consumption.end_date}.`}
        {consumptionState === "error" && " Consumption could not be loaded. Refresh the page to retry."}
      </p>}
      <Card className="overflow-hidden">
        {canEditProducts && <p className="px-4 py-2 text-xs text-slate-500 border-b border-slate-100">Edit fields directly. Press Enter or leave a field to save. Press Escape to cancel.</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-sm" style={{ minWidth: Math.max(480, visibleColumns.length * 145) }}>
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>{visibleColumns.map((key) => <SortableHeader key={key} column={key} label={PRODUCT_COLUMNS[key].label} sort={sort} onSort={setSort} numeric={PRODUCT_COLUMNS[key].numeric} />)}
                <th className="px-4 py-3"></th></tr>
            </thead>
            <tbody>
              {pageProducts.map((p) => (
                <tr key={p.id} className="border-t border-slate-100 hover:bg-slate-50" data-testid={`product-row-${p.id}`}>
                  {visibleColumns.map((key) => {
                    if (key === "name") return (<td key={key} className="px-4 py-2.5">
                    <InlineText value={p.name} multiline disabled={!canEditProducts} label={`Product name for ${p.sku}`} testId={`inline-name-${p.id}`} onSave={(value) => updateTextField(p, "name", value)} />
                    {p.active === false && <span className="text-[10px] rounded-full bg-slate-100 text-slate-600 px-2 py-0.5">INACTIVE</span>}
                    {p.product_type === "PROMO" && <span className="text-[10px] rounded-full bg-fuchsia-100 text-fuchsia-700 px-2 py-0.5">PROMO</span>}
                  </td>);
                    if (key === "category") return (<td key={key} className="px-4 py-2.5 text-slate-600">
                    <Select value={p.category_id || "uncategorized"} onValueChange={(value) => updateProductCategory(p, value)}>
                      <SelectTrigger disabled={!canEditProducts} className="h-9 min-w-44 bg-white" data-testid={`inline-category-${p.id}`} aria-label={`Category for ${p.name}`}>
                        <SelectValue placeholder="Select category" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="uncategorized">Uncategorized</SelectItem>
                        {categories.map((category) => <SelectItem key={category.id} value={category.id}>{category.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </td>);
                    if (key === "price") return (<td key={key} className="px-4 py-2.5 text-right"><InlineNumber value={p.price} currency disabled={!canEditProducts} testId={`inline-price-${p.id}`} onSave={(value) => updateProductValue(p, "price", value)} /></td>);
                    if (key === "cost") return (<td key={key} className="px-4 py-2.5 text-right">{p.product_type === "PROMO" ? (financialsByProduct.get(p.id)?.cost == null ? "—" : peso(financialsByProduct.get(p.id).cost)) : <InlineNumber value={financialsByProduct.get(p.id)?.cost ?? p.average_cost} currency disabled={!canEditProducts} testId={`inline-cost-${p.id}`} onSave={(value) => updateProductValue(p, "cost", value)} />}</td>);
                    if (key === "margin") return (<td key={key} data-testid={`product-live-margin-${p.id}`} className="px-4 py-2.5 text-right text-slate-500">{financialsByProduct.get(p.id)?.margin == null ? "—" : `${financialsByProduct.get(p.id).margin.toFixed(2)}%`}</td>);
                    if (key === "stock") return (<td key={key} className="px-4 py-2.5 text-right">
                    <InlineNumber value={levelByProduct[p.id]?.quantity || 0} wholeNumber disabled={!canEditStock || p.product_type === "PROMO" || p.track_inventory === false}
                      testId={`inline-stock-${p.id}`} onSave={(value) => updateStockOnHand(p, value)} />
                    {levelByProduct[p.id]?.available_quantity != null && levelByProduct[p.id]?.available_quantity !== levelByProduct[p.id]?.quantity &&
                      <div className="text-[11px] font-semibold text-slate-600">{levelByProduct[p.id].available_quantity} available</div>}
                    {levelByProduct[p.id]?.status === "LOW" && <div className="text-[11px] font-semibold text-amber-600">Low stock</div>}
                    {levelByProduct[p.id]?.status === "OUT" && <div className="text-[11px] font-semibold text-red-600">Out of stock</div>}
                    {p.product_type === "PROMO" && <div className="text-[10px] text-fuchsia-600">From components</div>}
                  </td>);
                    if (["sku", "barcode", "generic_name", "brand", "strength", "dosage_form", "pack_size", "shelf_code"].includes(key)) return <td key={key} className="px-4 py-2.5"><InlineText value={p[key]} disabled={!canEditProducts} label={`${PRODUCT_COLUMNS[key].label} for ${p.name}`} testId={`inline-${key}-${p.id}`} onSave={(value) => updateTextField(p, key, value)} /></td>;
                    if (["reorder_level", "reorder_qty", "latest_cost"].includes(key)) return <td key={key} className="px-4 py-2.5 text-right"><InlineNumber value={p[key]} wholeNumber={key !== "latest_cost"} currency={key === "latest_cost"} disabled={!canEditProducts || p.product_type === "PROMO"} testId={`inline-${key}-${p.id}`} onSave={(value) => updateProductValue(p, key, value)} /></td>;
                    if (["supplier", "rx_classification", "tax_mode"].includes(key)) {
                      const field = key === "supplier" ? "supplier_id" : key;
                      const options = key === "supplier" ? [["none", "No supplier"], ...suppliers.map((s) => [s.id, s.company])] : key === "tax_mode" ? [["VAT", "VATable (12%)"], ["EXEMPT", "VAT-Exempt"], ["ZERO", "Zero-Rated"]] : [["OTC", "OTC"], ["RX", "Prescription (RX)"]];
                      return <td key={key} className="px-4 py-2.5"><InlineChoice value={p[field] || (key === "supplier" ? "none" : options[0][0])} options={options} disabled={!canEditProducts} label={`${PRODUCT_COLUMNS[key].label} for ${p.name}`} testId={`inline-${key}-${p.id}`} onSave={(value) => updateProductFields(p, { [field]: value === "none" ? null : value }, PRODUCT_COLUMNS[key].label)} /></td>;
                    }
                    if (["track_inventory", "track_lots", "track_expiry", "discount_eligible"].includes(key)) return <td key={key} className="px-4 py-2.5"><InlineChoice value={p[key] ? "true" : "false"} options={[["true", "Yes"], ["false", "No"]]} disabled={!canEditProducts || (p.product_type === "PROMO" && key !== "discount_eligible")} label={`${PRODUCT_COLUMNS[key].label} for ${p.name}`} testId={`inline-${key}-${p.id}`} onSave={(value) => updateProductFields(p, { [key]: value === "true" }, PRODUCT_COLUMNS[key].label)} /></td>;
                    if (key === "product_type") return <td key={key} className="px-4 py-2.5"><button type="button" disabled={!canEditProducts} onClick={() => setEditing(p)} className="text-primary underline disabled:text-slate-600 disabled:no-underline" title="Configure product type and included products">{p.product_type === "PROMO" ? "Promotional SKU" : "Regular"}</button></td>;
                    let value = p[key];
                    if (key === "consumption") value = consumptionState === "loading" ? "Loading." : consumptionState === "error" ? "-"
                      : `${Number(consumption?.byProduct[p.id]?.[consumptionBasis] || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / ${consumptionBasis === "daily" ? "day" : consumptionBasis === "weekly" ? "week" : "30 days"}`;
                    if (key === "supplier") value = suppliers.find((s) => s.id === p.supplier_id)?.company;
                    if (key === "stock_value") value = peso(levelByProduct[p.id]?.stock_value || 0);
                    if (key === "latest_cost") value = peso(p.latest_cost || 0);
                    if (key === "product_type") value = p.product_type === "PROMO" ? "Promotional SKU" : "Regular";
                    if (["track_inventory", "track_lots", "track_expiry", "discount_eligible"].includes(key)) value = value ? "Yes" : "No";
                    return <td key={key} className={`px-4 py-2.5 ${PRODUCT_COLUMNS[key].numeric ? "text-right" : ""}`}>{value ?? "-"}</td>;
                  })}
                  <td className="px-4 py-2.5 text-right">
                    <div className="inline-flex items-center gap-1">
                      {canEditProducts && <button type="button" onClick={() => setStatusTarget(p)} data-testid={`product-status-${p.id}`}
                        aria-label={`${p.active === false ? "Reactivate" : "Deactivate"} ${p.name}`}
                        className="text-xs font-semibold text-primary hover:bg-primary/10 px-2 py-1.5 rounded whitespace-nowrap">
                        {p.active === false ? "Reactivate" : "Deactivate"}
                      </button>}
                      <button onClick={() => setEditing(p)} aria-label={`Edit ${p.name}`} data-testid={`edit-product-${p.id}`} className="text-primary hover:bg-primary/10 p-1.5 rounded"><Pencil className="w-4 h-4" /></button>
                      {canDelete && <button onClick={() => setDeleting(p)} aria-label={`Delete ${p.name}`} data-testid={`delete-product-${p.id}`} className="text-red-500 hover:bg-red-50 p-1.5 rounded"><Trash2 className="w-4 h-4" /></button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filtered.length > 0 && <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-slate-100 text-sm text-slate-500">
          <span>Showing {(page - 1) * pageSize + 1}-{Math.min(page * pageSize, sortedProducts.length)} of {sortedProducts.length}</span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous</Button>
            <span>Page {page} of {pageCount}</span>
            <Button variant="outline" size="sm" disabled={page >= pageCount} onClick={() => setPage((current) => Math.min(pageCount, current + 1))}>Next</Button>
          </div>
        </div>}
        {!filtered.length && <Empty text="No products match your search." />}
      </Card>

      {columnsOpen && <ColumnCustomizer columns={columns} defaults={defaultColumns} admin={admin}
        definitions={PRODUCT_COLUMNS} normalize={normalizeProductColumns} allowed={allowedColumn}
        settingKey="product_columns" viewName="products" onClose={() => setColumnsOpen(false)}
        onSave={saveColumns} onDefaultSaved={setDefaultColumns} />}
      {editing && <ProductDialog product={editing} products={products} categories={categories} suppliers={suppliers} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {importOpen && <ImportDialog onClose={() => setImportOpen(false)} onDone={() => { setImportOpen(false); load(); }} />}
      {exportOpen && <ProductExportDialog store={store} onClose={() => setExportOpen(false)} />}
      {catOpen && <CategoryDialog products={products} onClose={() => setCatOpen(false)} onChanged={loadCats} />}
      {statusTarget && (
        <Dialog open={true} onOpenChange={(open) => { if (!open && !statusBusy) setStatusTarget(null); }}>
          <DialogContent className="max-w-md" data-testid="product-status-dialog">
            <DialogHeader><DialogTitle>{statusTarget.active === false ? "Reactivate" : "Deactivate"} product?</DialogTitle></DialogHeader>
            <p className="text-sm text-slate-600"><b>{statusTarget.name}</b> {statusTarget.active === false ? "will be available in the POS again." : "will be hidden from the POS. Stock and transaction history will be preserved."}</p>
            <DialogFooter>
              <Button variant="outline" disabled={statusBusy} onClick={() => setStatusTarget(null)}>Cancel</Button>
              <Button disabled={statusBusy} data-testid="confirm-product-status" onClick={async () => {
                setStatusBusy(true);
                try {
                  await updateProductFields(statusTarget, { active: statusTarget.active === false }, "Product status");
                  setStatusTarget(null);
                } catch (_) { /* updateProductFields displays the error; keep the dialog open. */ }
                finally { setStatusBusy(false); }
              }}>{statusBusy ? "Saving." : statusTarget.active === false ? "Reactivate" : "Deactivate"}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {deleting && (
        <Dialog open={true} onOpenChange={(value) => { if (!value && !deleteBusy) setDeleting(null); }}>
          <DialogContent className="max-w-md" data-testid="delete-product-dialog">
            <DialogHeader><DialogTitle>Delete product?</DialogTitle></DialogHeader>
            <div className="space-y-2 text-sm text-slate-600">
              <p><span className="font-semibold text-slate-900">{deleting.name}</span> ({deleting.sku || "No SKU"}) will be permanently deleted.</p>
              <p>Products with stock or transaction history cannot be deleted. Make those products inactive instead.</p>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteBusy}>Cancel</Button>
              <Button variant="destructive" onClick={deleteProduct} disabled={deleteBusy} data-testid="confirm-delete-product">{deleteBusy ? "Deleting." : "Delete Product"}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

const EXPORT_LABELS = {
  sku: "SKU",
  fda_reg_no: "FDA Registration Number",
  average_consumption_daily: "Average Consumption (units/day)",
  average_consumption_weekly: "Average Consumption (units/week)",
  average_consumption_30_days: "Average Consumption (units/30 days)",
};

function ProductExportDialog({ store, onClose }) {
  const [options, setOptions] = useState(null);
  const [selected, setSelected] = useState([]);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get("/products/export/columns").then(({ data }) => {
      if (cancelled) return;
      setOptions(data);
      setSelected(data.defaults);
    }).catch(() => { if (!cancelled) setLoadError(true); });
    return () => { cancelled = true; };
  }, []);

  const download = async () => {
    setBusy(true);
    try {
      const columns = options.columns.filter((field) => selected.includes(field)).join(",");
      const { data } = await api.get("/products/export/csv", { params: { columns, store_id: store } });
      const url = URL.createObjectURL(new Blob([data.csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = data.filename || "kdplus-products.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      toast.success(`Exported ${data.count} product${data.count === 1 ? "" : "s"}`);
      onClose();
    } catch (error) {
      toast.error(apiError(error.response?.data?.detail) || "Export failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Export Products</DialogTitle></DialogHeader>
        <p className="text-sm text-slate-600">
          Choose the CSV columns for the whole catalog. Consumption uses net units sold for {ACTIVE_STORES.find((branch) => branch.id === store)?.name || "the selected store"} over the last 30 completed days.
        </p>
        {loadError && <p role="alert" className="text-sm text-red-700">Export columns could not be loaded. Reopen Export Products to retry.</p>}
        {!options && !loadError && <p role="status">Loading export columns.</p>}
        {options && <>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setSelected(options.columns)}>Select all</Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setSelected([])}>Clear all</Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setSelected(options.defaults)}>Restore defaults</Button>
          </div>
          <fieldset disabled={busy} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {options.columns.map((field) => (
              <label key={field} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={selected.includes(field)} onChange={(event) => {
                  const checked = event.target.checked;
                  setSelected((previous) => checked ? [...previous, field] : previous.filter((item) => item !== field));
                }} />
                {EXPORT_LABELS[field] || PRODUCT_COLUMNS[field]?.label || field.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())}
              </label>
            ))}
          </fieldset>
        </>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy || !selected.length} onClick={download}>{busy ? "Exporting." : "Download CSV"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CategoryDialog({ products, onClose, onChanged }) {
  const [items, setItems] = useState([]);
  const [name, setName] = useState("");
  const [shelf, setShelf] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () => api.get("/categories").then((r) => setItems(r.data));
  useEffect(() => { load(); }, []);

  const usage = (cid) => products.filter((p) => p.category_id === cid).length;

  const add = async () => {
    if (!name.trim()) { toast.error("Category name is required"); return; }
    setBusy(true);
    try {
      await api.post("/categories", { name: name.trim(), shelf_code: shelf.trim(), display_order: items.length });
      setName(""); setShelf("");
      toast.success("Category added");
      await load(); onChanged();
    } catch (e) { toast.error(apiError(e.response?.data?.detail) || "Failed to add"); }
    finally { setBusy(false); }
  };

  const del = async (c) => {
    try {
      await api.delete(`/categories/${c.id}`);
      toast.success("Category deleted");
      await load(); onChanged();
    } catch (e) { toast.error(apiError(e.response?.data?.detail) || "Failed to delete"); }
  };

  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="max-w-lg max-h-[88vh] overflow-y-auto" data-testid="category-dialog">
        <DialogHeader><DialogTitle>Manage Categories</DialogTitle></DialogHeader>

        <div className="flex items-end gap-2">
          <label className="block flex-1"><span className="text-[11px] font-bold uppercase text-slate-500">New Category</span>
            <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="e.g. Ophthalmic" data-testid="new-category-name"
              className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" /></label>
          <label className="block w-28"><span className="text-[11px] font-bold uppercase text-slate-500">Shelf</span>
            <input value={shelf} onChange={(e) => setShelf(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="H1" data-testid="new-category-shelf"
              className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" /></label>
          <Button onClick={add} disabled={busy} data-testid="add-category-btn" className="bg-primary hover:bg-teal-800"><Plus className="w-4 h-4 mr-1" />Add</Button>
        </div>

        <div className="mt-4 border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-[50vh] overflow-y-auto">
          {items.map((c) => {
            const n = usage(c.id);
            return (
              <div key={c.id} className="flex items-center justify-between px-3 py-2.5" data-testid={`category-row-${c.id}`}>
                <div>
                  <div className="text-sm font-semibold text-slate-800">{c.name}</div>
                  <div className="text-xs text-slate-400">{c.shelf_code ? `Shelf ${c.shelf_code} � ` : ""}{n} product{n === 1 ? "" : "s"}</div>
                </div>
                <button onClick={() => del(c)} data-testid={`delete-category-${c.id}`} title={n ? "Reassign products before deleting" : "Delete"}
                  className="text-red-500 hover:bg-red-50 p-1.5 rounded disabled:opacity-30 disabled:cursor-not-allowed" disabled={n > 0}>
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            );
          })}
          {!items.length && <div className="px-3 py-6 text-center text-sm text-slate-400">No categories yet. Add one above.</div>}
        </div>

        <DialogFooter><Button variant="outline" onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ImportDialog({ onClose, onDone }) {
  const [csv, setCsv] = useState("");
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);

  const onFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setCsv(String(reader.result));
    reader.readAsText(file);
  };
  const getTemplate = async () => {
    const { data } = await api.get("/products/import/template");
    const blob = new Blob([data.template], { type: "text/csv" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "product-import-template.csv"; a.click();
  };
  const validate = async () => {
    if (!csv.trim()) { toast.error("Paste CSV or choose a file first"); return; }
    setBusy(true);
    try { const { data } = await api.post("/products/import/validate", { csv }); setPreview(data); }
    catch (e) { toast.error(e.response?.data?.detail || "Validation failed"); } finally { setBusy(false); }
  };
  const commit = async () => {
    setBusy(true);
    try { const { data } = await api.post("/products/import/commit", { csv, overwrite_duplicates: true }); toast.success(`Created ${data.created} � updated ${data.updated} � errors ${data.errors}`); onDone(); }
    catch (e) { toast.error(e.response?.data?.detail || "Import failed"); } finally { setBusy(false); }
  };
  const tone = { new: "bg-emerald-100 text-emerald-700", duplicate: "bg-amber-100 text-amber-700", error: "bg-red-100 text-red-700" };

  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="max-w-3xl max-h-[88vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Import Products from CSV</DialogTitle></DialogHeader>
        {!preview ? (
          <div className="space-y-3">
            <div className="flex items-center gap-3 flex-wrap">
              <button onClick={getTemplate} data-testid="import-template-btn" className="text-sm text-primary hover:underline flex items-center gap-1"><FileDown className="w-4 h-4" />Download template</button>
              <label className="text-sm text-accent hover:underline cursor-pointer flex items-center gap-1"><Upload className="w-4 h-4" />Choose CSV file<input type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} data-testid="import-file" /></label>
            </div>
            <textarea value={csv} onChange={(e) => setCsv(e.target.value)} data-testid="import-csv-text" rows={10} placeholder="Paste CSV here or download the complete template above"
              className="w-full px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm font-mono" />
            <div className="text-xs text-slate-500">The complete template includes product details, pharmacy classifications, pricing, tax, reorder settings, and inventory tracking options. Use true/false for checkbox fields. Category and Supplier are matched by name. Matching SKU, barcode, or product names will update the existing product; the last matching row in the file wins. Existing stock is preserved.</div>
            <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={validate} disabled={busy} data-testid="import-validate" className="bg-primary hover:bg-teal-800">Validate & Preview</Button></DialogFooter>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex gap-3 text-sm" data-testid="import-summary">
              <span className="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-700 font-semibold">{preview.summary.new} new</span>
              <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-700 font-semibold">{preview.summary.duplicate} duplicate</span>
              <span className="px-2.5 py-1 rounded-full bg-red-100 text-red-700 font-semibold">{preview.summary.error} error</span>
              <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 font-semibold">{preview.summary.total} total</span>
            </div>
            <div className="max-h-[45vh] overflow-auto border border-slate-200 rounded-lg">
              <table className="w-full min-w-[680px] text-sm">
                <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500 sticky top-0"><tr>
                  <th className="px-3 py-2">Status</th><th className="px-3 py-2">Name</th><th className="px-3 py-2">SKU</th><th className="px-3 py-2 text-right">Price</th><th className="px-3 py-2 text-right">Stock</th><th className="px-3 py-2">Notes</th></tr></thead>
                <tbody>
                  {preview.rows.map((r, i) => (
                    <tr key={i} className="border-t border-slate-100">
                      <td className="px-3 py-1.5"><span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${tone[r.status]}`}>{r.status}</span></td>
                      <td className="px-3 py-1.5">{r.name}</td><td className="px-3 py-1.5 text-slate-500">{r.sku}</td>
                      <td className="px-3 py-1.5 text-right">{r.price}</td><td className="px-3 py-1.5 text-right">{r.stock}</td>
                      <td className="px-3 py-1.5 text-xs text-slate-400">{r.messages.join("; ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setPreview(null)}>Back</Button>
              <Button onClick={commit} disabled={busy || (preview.summary.new === 0 && preview.summary.duplicate === 0)} data-testid="import-commit" className="bg-primary hover:bg-teal-800">Import &amp; Update {preview.summary.new + preview.summary.duplicate} Product(s)</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ProductDialog({ product, products, categories, suppliers, onClose, onSaved }) {
  const [f, setF] = useState({ ...empty, ...product, components: product.components || [] });
  const [manualCost, setManualCost] = useState(product.average_cost ?? product.acquisition_cost ?? 0);
  const [costEdited, setCostEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const isNew = !product.id;
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));

  const cost = Number(manualCost || 0);
  const price = Number(f.price || 0);
  const margin = price > 0 ? (((price - cost) / price) * 100).toFixed(1) : 0;
  const markup = cost > 0 ? (((price - cost) / cost) * 100).toFixed(1) : 0;
  const regularProducts = products.filter((p) => p.id !== product.id && (p.product_type || "REGULAR") === "REGULAR" && p.active !== false && p.track_inventory !== false);
  const addComponent = () => {
    const candidate = regularProducts.find((p) => !(f.components || []).some((c) => c.product_id === p.id));
    if (!candidate) { toast.error("No more regular inventory products are available"); return; }
    set("components", [...(f.components || []), { product_id: candidate.id, quantity: 1 }]);
  };
  const updateComponent = (index, key, value) => set("components", (f.components || []).map((c, i) => i === index ? { ...c, [key]: value } : c));
  const removeComponent = (index) => set("components", (f.components || []).filter((_, i) => i !== index));

  const save = async () => {
    if (!f.name) { toast.error("Name is required"); return; }
    if (f.product_type === "PROMO" && !(f.components || []).length) { toast.error("Add at least one regular product to this promotion"); return; }
    setBusy(true);
    try {
      const promo = f.product_type === "PROMO";
      const enteredCost = Number(manualCost) || 0;
      const body = { ...f, auto_sku: isNew && (!f.sku || f.sku === product.sku),
        acquisition_cost: costEdited ? enteredCost : Number(f.acquisition_cost) || 0,
        average_cost: costEdited ? enteredCost : Number(f.average_cost) || Number(f.acquisition_cost) || 0,
        latest_cost: costEdited ? enteredCost : Number(f.latest_cost) || Number(f.average_cost) || Number(f.acquisition_cost) || 0,
        price: Number(f.price) || 0, conversion_factor: Number(f.conversion_factor) || 1, reorder_level: Number(f.reorder_level) || 0, reorder_qty: Number(f.reorder_qty) || 0, max_stock: Number(f.max_stock) || 0,
        components: promo ? (f.components || []).map((c) => ({ product_id: c.product_id, quantity: Number(c.quantity) || 0 })) : [],
        track_inventory: promo ? false : f.track_inventory, track_lots: promo ? false : f.track_lots, track_expiry: promo ? false : f.track_expiry };
      if (isNew) await api.post("/products", body); else await api.put(`/products/${f.id}`, body);
      toast.success("Product saved"); onSaved();
    } catch (e) { toast.error(apiError(e.response?.data?.detail || e.message) || "Save failed"); } finally { setBusy(false); }
  };

  // NOTE: `inp` is a plain render helper that is CALLED (not used as a JSX
  // component like <Inp/>). Declaring an inline component and rendering it as
  // an element remounts its <input> on every keystroke  focus loss. Calling a
  // function that returns JSX reconciles by position and preserves focus.
  const inp = (k, label, opts = {}) => (
    <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">{label}</span>
      <input type={opts.type || "text"} value={f[k] ?? ""} onFocus={opts.type === "number" ? (e) => e.currentTarget.select() : undefined} onChange={(e) => set(k, e.target.value)} placeholder={opts.ph} data-testid={`pf-${k}`}
        className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" /></label>
  );

  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="max-w-2xl max-h-[88vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{isNew ? "New Product" : "Edit Product"}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">{inp("name", "Product Name")}</div>
          <label className="block sm:col-span-2"><span className="text-[11px] font-bold uppercase text-slate-500">Product Type</span>
            <Select value={f.product_type || "REGULAR"} onValueChange={(v) => setF((current) => ({ ...current, product_type: v, components: v === "PROMO" ? current.components || [] : [] }))}>
              <SelectTrigger className="mt-1" data-testid="pf-product-type"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="REGULAR">Regular product</SelectItem><SelectItem value="PROMO">Promotional SKU (uses regular product stock)</SelectItem></SelectContent>
            </Select>
          </label>
          {f.product_type === "PROMO" && (
            <div className="sm:col-span-2 rounded-xl border border-fuchsia-200 bg-fuchsia-50/60 p-3 space-y-2" data-testid="promo-components">
              <div className="flex items-center justify-between gap-3">
                <div><div className="text-sm font-bold text-slate-800">Products included</div><div className="text-xs text-slate-500">Selling one promo deducts these quantities from the regular SKUs.</div></div>
                <Button type="button" variant="outline" size="sm" onClick={addComponent} data-testid="add-promo-component"><Plus className="w-4 h-4 mr-1" />Add</Button>
              </div>
              {(f.components || []).map((component, index) => (
                <div key={`${component.product_id}-${index}`} className="grid grid-cols-[minmax(0,1fr)_78px_36px] gap-2 items-end sm:grid-cols-[minmax(0,1fr)_110px_36px]">
                  <label><span className="text-[10px] font-bold uppercase text-slate-500">Regular product</span>
                    <Select value={component.product_id} onValueChange={(v) => updateComponent(index, "product_id", v)}>
                      <SelectTrigger className="mt-1 bg-white" data-testid={`promo-component-${index}`}><SelectValue placeholder="Select product" /></SelectTrigger>
                      <SelectContent>{regularProducts.map((p) => <SelectItem key={p.id} value={p.id} disabled={(f.components || []).some((c, i) => i !== index && c.product_id === p.id)}>{p.name} � {p.sku}</SelectItem>)}</SelectContent>
                    </Select>
                  </label>
                  <label><span className="text-[10px] font-bold uppercase text-slate-500">Qty deducted</span>
                    <input type="number" min="0.01" step="0.01" value={component.quantity} onFocus={(e) => e.currentTarget.select()} onChange={(e) => updateComponent(index, "quantity", e.target.value)} data-testid={`promo-quantity-${index}`} className="w-full mt-1 px-3 py-2 rounded-lg bg-white border border-slate-200 text-sm" />
                  </label>
                  <button type="button" onClick={() => removeComponent(index)} aria-label="Remove component" className="h-10 text-red-500 hover:bg-red-100 rounded-lg"><Trash2 className="w-4 h-4 mx-auto" /></button>
                </div>
              ))}
            </div>
          )}
          {inp("generic_name", "Generic Name")}{inp("brand", "Brand")}
          <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Category</span>
            <Select value={f.category_id || ""} onValueChange={(v) => set("category_id", v)}><SelectTrigger className="mt-1" data-testid="pf-category"><SelectValue placeholder="Select" /></SelectTrigger>
              <SelectContent>{categories.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}</SelectContent></Select></label>
          <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Supplier</span>
            <Select value={f.supplier_id || ""} onValueChange={(v) => set("supplier_id", v)}><SelectTrigger className="mt-1"><SelectValue placeholder="Select" /></SelectTrigger>
              <SelectContent>{suppliers.map((s) => <SelectItem key={s.id} value={s.id}>{s.company}</SelectItem>)}</SelectContent></Select></label>
          {inp("sku", "SKU", { ph: "Automatically generated" })}{inp("barcode", "Barcode")}
          {inp("strength", "Strength", { ph: "500mg" })}{inp("dosage_form", "Dosage Form", { ph: "Tablet" })}
          <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Rx Class</span>
            <Select value={f.rx_classification} onValueChange={(v) => set("rx_classification", v)}><SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="OTC">OTC</SelectItem><SelectItem value="RX">Prescription (RX)</SelectItem></SelectContent></Select></label>
          <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Tax Mode</span>
            <Select value={f.tax_mode} onValueChange={(v) => set("tax_mode", v)}><SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="VAT">VATable (12%)</SelectItem><SelectItem value="EXEMPT">VAT-Exempt</SelectItem><SelectItem value="ZERO">Zero-Rated</SelectItem></SelectContent></Select></label>
          {f.product_type !== "PROMO" ? (
            <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Cost (?)</span>
              <input type="number" value={manualCost} onFocus={(e) => e.currentTarget.select()} onChange={(e) => { setManualCost(e.target.value); setCostEdited(true); }} data-testid="pf-acquisition_cost"
                className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" />
            </label>
          ) : <div className="text-xs text-slate-500 rounded-lg bg-slate-50 p-3 self-end">Cost is calculated from the regular products.</div>}{inp("price", "Selling Price (?)", { type: "number" })}
          <div className="sm:col-span-2 text-xs text-slate-500 bg-slate-50 rounded-lg p-2.5">Markup: <b className="text-slate-700">{markup}%</b> � Gross Margin: <b className="text-slate-700">{margin}%</b></div>
          {inp("reorder_level", "Reorder Level", { type: "number" })}{inp("reorder_qty", "Reorder Qty", { type: "number" })}
          {inp("shelf_code", "Shelf Code", { ph: "A1" })}{inp("storage", "Storage", { ph: "Store below 30�C" })}
          <div className="sm:col-span-2 flex flex-wrap gap-4 pt-1">
            {[["track_lots", "Track Lots"], ["track_expiry", "Track Expiry"], ["track_inventory", "Track Inventory"], ["discount_eligible", "Discount Eligible"], ["open_price", "Open price at POS"], ["refrigerated", "Refrigerated"]].filter(([k]) => f.product_type !== "PROMO" || !["track_lots", "track_expiry", "track_inventory"].includes(k)).map(([k, l]) => (
              <label key={k} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f[k]} onChange={(e) => set(k, e.target.checked)} data-testid={`pf-${k}`} className="w-4 h-4 accent-teal-600" />{l}</label>
            ))}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy} data-testid="save-product" className="bg-primary hover:bg-teal-800">{busy ? "Saving." : "Save Product"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
