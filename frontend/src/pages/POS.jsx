import React, { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { useNavigate } from "react-router-dom";
import {
  Search, Plus, Minus, Trash2, X, ShoppingCart, Wifi, ArrowLeft, Printer, UserPlus, Barcode,
  RefreshCw, CloudOff, AlertCircle, Receipt, ClipboardPlus, BookmarkPlus, FolderOpen, Star,
} from "lucide-react";
import api, { peso, fmtDate } from "@/lib/api";
import { getCache, saveCache, enqueueSale, queueCount, syncQueue } from "@/lib/offline";
import { useAuth } from "@/context/AuthContext";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import BrandLogo from "@/components/BrandLogo";
import { matchesSearchTerms } from "@/lib/utils";
import { openCashDrawerForSale, printThermalReceipt, printThermalTicket } from "@/lib/receiptPrint";
import { ACTIVE_STORES } from "@/lib/stores";
import { productMargin } from "@/lib/productMargin";
import { selectFavoriteProducts } from "@/lib/favoriteProducts";

const PAY_METHODS = ["Cash", "GCash", "Maya", "Credit Card", "Debit Card", "Bank Transfer"];

function getInventoryRequirements(lines, productsById) {
  const requirements = {};
  for (const line of lines) {
    const product = productsById.get(line.product_id);
    const quantity = Number(line.qty) || 0;
    if (!product || quantity <= 0) continue;
    if ((product.product_type || "REGULAR") === "PROMO") {
      for (const component of product.components || []) {
        const componentProduct = productsById.get(component.product_id);
        if (componentProduct && componentProduct.track_inventory !== false) {
          requirements[component.product_id] = (requirements[component.product_id] || 0)
            + quantity * (Number(component.quantity) || 0);
        }
      }
    } else if (product.track_inventory !== false) {
      requirements[product.id] = (requirements[product.id] || 0) + quantity;
    }
  }
  return requirements;
}


function suggestedCashAmounts(total) {
  const due = Math.max(0, Number(Number(total || 0).toFixed(2)));
  const exact = due;
  const ceilings = due < 100
    ? [10, 20, 50, 100, 200, 500, 1000]
    : due < 500
      ? [10, 50, 100, 200, 500, 1000]
      : [10, 50, 100, 500, 1000];
  const amounts = [exact];
  ceilings.forEach((step) => {
    const rounded = Math.ceil(due / step) * step;
    if (rounded >= due && !amounts.some((amount) => Math.abs(amount - rounded) < 0.001)) amounts.push(rounded);
  });
  return amounts.slice(0, 5);
}

export default function POS() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const canBack = user?.kind === "user" || ["owner", "admin", "manager", "pharmacist", "inventory"].includes(user?.role);
  const goBack = () => { if (canBack) navigate("/"); else logout(); };
  const [products, setProducts] = useState([]);
  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const [categories, setCategories] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [settings, setSettings] = useState({});
  const [levels, setLevels] = useState({});
  const [levelsLoaded, setLevelsLoaded] = useState(false);
  const [storeId, setStoreId] = useState("store_main");
  const [cat, setCat] = useState("all");
  const [favoriteDays, setFavoriteDays] = useState(30);
  const [favoriteResult, setFavoriteResult] = useState(null);
  const [favoritesVersion, setFavoritesVersion] = useState(0);
  const [q, setQ] = useState("");
  const [cart, setCart] = useState([]);
  const [qtyDrafts, setQtyDrafts] = useState({});
  const [parkedTickets, setParkedTickets] = useState([]);
  const [showParkedTickets, setShowParkedTickets] = useState(false);
  const [ticketBusy, setTicketBusy] = useState(false);
  const [activeParkedTicketId, setActiveParkedTicketId] = useState(null);
  const [showTicketNameDialog, setShowTicketNameDialog] = useState(false);
  const [ticketName, setTicketName] = useState("");
  const [online, setOnline] = useState(navigator.onLine);
  const [syncStatus, setSyncStatus] = useState("idle"); // idle | syncing | error
  const [pending, setPending] = useState(queueCount());
  const [checkout, setCheckout] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const [lastSale, setLastSale] = useState(null);
  const [shift, setShift] = useState(null);
  const [shiftLoading, setShiftLoading] = useState(true);
  const [showClose, setShowClose] = useState(false);
  const [showUnavailable, setShowUnavailable] = useState(false);
  const searchRef = useRef();

  const cacheShift = (value) => {
    const cached = getCache();
    saveCache({ activeShifts: { ...(cached.activeShifts || {}), [storeId]: value || null } });
  };

  const finishClosedShift = useCallback(async () => {
    const cached = getCache();
    saveCache({ activeShifts: { ...(cached.activeShifts || {}), [storeId]: null } });
    setShowClose(false);
    setShift(null);
    toast.success("Shift closed. You have been logged out.");
    await logout();
    navigate("/login", { replace: true });
  }, [logout, navigate, storeId]);

  const loadShift = () => {
    setShiftLoading(true);
    return api.get(`/pos/shifts/current?store_id=${storeId}&register_id=reg_1`)
      .then((r) => { const current = r.data || null; setShift(current); cacheShift(current); })
      .catch(() => setShift(getCache().activeShifts?.[storeId] || null))
      .finally(() => setShiftLoading(false));
  };
  useEffect(() => { loadShift(); }, [storeId]); // eslint-disable-line

  const refreshLevels = () => api.get(`/inventory/levels?store_id=${storeId}`).then((lv) => {
    const lm = {}; lv.data.forEach((x) => (lm[x.product_id] = x.quantity)); setLevels(lm); setLevelsLoaded(true);
  }).catch(() => {});

  const loadParkedTickets = useCallback(() => api.get("/pos/parked-tickets", { params: { store_id: storeId } })
    .then((r) => setParkedTickets(r.data)).catch(() => setParkedTickets([])), [storeId]);
  useEffect(() => { loadParkedTickets(); }, [loadParkedTickets]);

  const openSaveTicketDialog = () => {
    if (!activeParkedTicketId) setTicketName("");
    setShowTicketNameDialog(true);
  };

  const saveTicket = async () => {
    if (!cart.length) return;
    setTicketBusy(true);
    try {
      const { data } = await api.post("/pos/parked-tickets", {
        store_id: storeId, ticket_name: ticketName.trim(), ticket_id: activeParkedTicketId || undefined,
        items: cart.map(({ product_id, qty, unit_price, open_price }) => ({
          product_id, qty, ...(open_price ? { unit_price: Number(unit_price) || 0 } : {}),
        })),
      });
      setParkedTickets((old) => [data, ...old.filter((t) => t.id !== activeParkedTicketId)]);
      setCart([]); setActiveParkedTicketId(null); setMobileCartOpen(false);
      setShowTicketNameDialog(false); setTicketName("");
      toast.success("Ticket saved. You can resume it from Saved Tickets.");
    } catch (e) { toast.error(e.response?.data?.detail || "Could not save ticket"); }
    finally { setTicketBusy(false); }
  };

  const resumeTicket = async (ticket) => {
    if (cart.length) { toast.error("Save or clear the current ticket before resuming another"); return; }
    const resumed = (ticket.items || []).map((line) => {
      const p = products.find((product) => product.id === line.product_id);
      if (!p || p.active === false) return null;
      return { product_id: p.id, name: p.name, unit_price: p.open_price ? Number(line.unit_price ?? p.price ?? 0) : Number(p.price), open_price: !!p.open_price, average_cost: Number(p.average_cost || 0), qty: Number(line.qty),
        tax_mode: p.tax_mode, discount_eligible: p.discount_eligible !== false };
    });
    if (!resumed.length || resumed.some((line) => !line)) {
      toast.error("This ticket contains a product that is no longer available. It remains saved."); return;
    }
    setCart(resumed); setActiveParkedTicketId(ticket.id); setShowParkedTickets(false);
    setTicketName(ticket.ticket_name || "");
    setMobileCartOpen(true); toast.success("Ticket resumed");
  };

  const deleteParkedTicket = async (ticket) => {
    setTicketBusy(true);
    try {
      await api.delete(`/pos/parked-tickets/${ticket.id}`);
      setParkedTickets((old) => old.filter((t) => t.id !== ticket.id));
      if (activeParkedTicketId === ticket.id) setActiveParkedTicketId(null);
      toast.success("Saved ticket deleted");
    } catch (e) { toast.error(e.response?.data?.detail || "Could not delete ticket"); }
    finally { setTicketBusy(false); }
  };

  const doSync = async () => {
    if (queueCount() === 0) { setPending(0); return; }
    setSyncStatus("syncing");
    try {
      const res = await syncQueue(api);
      setPending(res.pending);
      setSyncStatus(res.failed > 0 ? "error" : "idle");
      if (res.synced > 0) { toast.success(`${res.synced} offline sale(s) synced`); refreshLevels(); setFavoritesVersion((version) => version + 1); }
      if (res.failed > 0) toast.error(`${res.failed} sale(s) failed to sync — will retry`);
    } catch { setSyncStatus("error"); }
  };

  useEffect(() => {
    const on = () => { setOnline(true); doSync(); };
    const off = () => setOnline(false);
    window.addEventListener("online", on); window.addEventListener("offline", off);
    if (navigator.onLine) doSync();
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []); // eslint-disable-line

  useEffect(() => {
    setLevelsLoaded(false);
    Promise.all([
      api.get("/products?active=true&limit=10000"),
      api.get("/categories"),
      api.get("/customers"),
      api.get("/settings"),
      api.get(`/inventory/levels?store_id=${storeId}`),
    ]).then(([p, c, cu, s, lv]) => {
      setProducts(p.data); setCategories(c.data); setCustomers(cu.data); setSettings(s.data);
      const lm = {}; lv.data.forEach((x) => (lm[x.product_id] = x.quantity)); setLevels(lm); setLevelsLoaded(true);
      saveCache({ products: p.data, categories: c.data, customers: cu.data, settings: s.data });
    }).catch(() => {
      // Offline fallback: load catalog from the local cache so the register keeps working
      const c = getCache();
      if (c.products) {
        setProducts(c.products); setCategories(c.categories || []);
        setCustomers(c.customers || []); setSettings(c.settings || {});
        toast.info("Offline — using cached catalog");
      }
    });
  }, [storeId]);

  const favoriteKey = `${storeId}:${favoriteDays}`;

  // Cache best sellers per store and period for temporary offline access.
  useEffect(() => {
    let active = true;
    const cachedRows = getCache().favorites?.[favoriteKey];
    setFavoriteResult({ key: favoriteKey, rows: cachedRows, loading: online, error: !online });
    if (!online) return;

    api.get("/pos/favorites", { params: { store_id: storeId, days: favoriteDays, limit: 60 } })
      .then(({ data }) => {
        if (!active) return;
        const rows = Array.isArray(data?.items) ? data.items : [];
        setFavoriteResult({ key: favoriteKey, rows });
        const cached = getCache().favorites || {};
        try {
          saveCache({ favorites: { ...cached, [favoriteKey]: rows } });
        } catch {
          // The online ranking remains usable when browser storage is full.
        }
      })
      .catch(() => {
        if (!active) return;
        setFavoriteResult({ key: favoriteKey, rows: cachedRows, error: true });
      });
    return () => { active = false; };
  }, [storeId, favoriteDays, favoriteKey, favoritesVersion, online]);

  const currentFavorites = favoriteResult?.key === favoriteKey ? favoriteResult : null;
  const favoriteRows = currentFavorites?.rows;
  const favoritesLoading = !currentFavorites || currentFavorites.loading;
  const favoritesError = currentFavorites?.error;

  const favoriteProducts = useMemo(
    () => selectFavoriteProducts(products, favoriteRows),
    [products, favoriteRows]
  );

  const filtered = useMemo(() => {
    // Searching or scanning still searches the whole catalog in Favorites.
    let list = cat === "favorites" && !q.trim() ? favoriteProducts : products;
    if (cat !== "all" && cat !== "favorites") list = list.filter((p) => p.category_id === cat);
    if (q) {
      list = list.filter((p) => matchesSearchTerms(q, [p.name, p.generic_name, p.brand, p.sku, p.barcode, p.manufacturer]));
    }
    return list.slice(0, 120);
  }, [products, favoriteProducts, cat, q]);

  const reservedStock = useMemo(() => {
    const reserved = {};
    parkedTickets.forEach((ticket) => {
      if (ticket.id === activeParkedTicketId) return;
      const requirements = Array.isArray(ticket.reserved_stock)
        ? Object.fromEntries(ticket.reserved_stock.map((item) => [item.product_id, Number(item.quantity) || 0]))
        : getInventoryRequirements(ticket.items || [], productsById);
      Object.entries(requirements).forEach(([productId, qty]) => {
        reserved[productId] = (reserved[productId] || 0) + qty;
      });
    });
    return reserved;
  }, [parkedTickets, activeParkedTicketId, productsById]);

  const currentCartStock = useMemo(() => getInventoryRequirements(cart, productsById), [cart, productsById]);

  const warnIfStockExceeded = (nextCart, previousCart = cart) => {
    if (!levelsLoaded) return;
    const before = getInventoryRequirements(previousCart, productsById);
    const after = getInventoryRequirements(nextCart, productsById);
    const warnings = [];
    Object.entries(after).forEach(([productId, required]) => {
      const available = Number(levels[productId] || 0) - Number(reservedStock[productId] || 0);
      const priorShortage = Math.max(0, (before[productId] || 0) - available);
      const shortage = Math.max(0, required - available);
      if (shortage > priorShortage) {
        const product = productsById.get(productId);
        warnings.push(`${product?.name || "Item"}: ${Math.max(0, available)} available, ${required} requested`);
      }
    });
    if (warnings.length) toast.warning(`Stock balance warning — ${warnings.join("; ")}`);
  };

  const addToCart = (p) => {
    const existing = cart.find((i) => i.product_id === p.id);
    const nextCart = existing
      ? cart.map((i) => (i.product_id === p.id ? { ...i, qty: i.qty + 1 } : i))
      : [...cart, { product_id: p.id, name: p.name, unit_price: p.price, open_price: !!p.open_price, average_cost: Number(p.average_cost || 0), qty: 1, tax_mode: p.tax_mode, discount_eligible: p.discount_eligible !== false }];
    warnIfStockExceeded(nextCart);
    setCart(nextCart);
  };

  const onSearchKey = (e) => {
    if (e.key === "Enter") {
      const code = q.trim();
      const hit = products.find((p) => p.barcode === code || p.sku === code);
      if (hit) { addToCart(hit); setQ(""); toast.success(`Added ${hit.name}`); }
      else if (filtered.length === 1) { addToCart(filtered[0]); setQ(""); }
    }
  };

  const setQty = (id, delta) => {
    const nextCart = cart.map((i) => i.product_id === id ? { ...i, qty: Math.max(1, i.qty + delta) } : i);
    warnIfStockExceeded(nextCart);
    setCart(nextCart);
  };
  const setQtyAbs = (id, v) => {
    const nextCart = cart.map((i) => i.product_id === id ? { ...i, qty: Math.max(1, Number(v) || 1) } : i);
    warnIfStockExceeded(nextCart);
    setCart(nextCart);
  };
  const setUnitPrice = (id, value) => setCart((current) => current.map((item) =>
    item.product_id === id ? { ...item, unit_price: value } : item
  ));
  const removeItem = (id) => setCart((c) => c.filter((i) => i.product_id !== id));

  const subtotal = cart.reduce((s, i) => s + (Number(i.unit_price) || 0) * i.qty, 0);
  const printCurrentTicket = () => {
    const ticket = {
      id: `CURRENT-${Date.now()}`, created_at: new Date().toISOString(), created_by_name: user?.name,
      items: cart.map(({ name, unit_price, qty }) => ({ name, unit_price, qty })),
    };
    if (!printThermalTicket(ticket, settings)) toast.error("Could not prepare the ticket for printing");
  };

  return (
    <div className="h-[100dvh] flex flex-col bg-slate-100 overflow-hidden">
      {/* Top bar */}
      <div className="min-h-14 bg-white border-b border-slate-200 flex flex-wrap items-center px-2 sm:px-4 py-2 gap-2 sm:gap-3 shrink-0">
        <button onClick={goBack} data-testid="pos-back" title={canBack ? "Back to office" : "Exit / sign out"} className="p-2 rounded-lg hover:bg-slate-100"><ArrowLeft className="w-5 h-5" /></button>
        <BrandLogo className="h-8 sm:h-9 w-auto max-w-28 sm:max-w-none" />
        <Select value={storeId} onValueChange={(v) => {
          if (cart.length) { toast.error("Clear the current ticket before changing stores"); return; }
          setShift(null); setStoreId(v);
        }}>
          <SelectTrigger className="w-36 sm:w-44 h-9" data-testid="pos-store"><SelectValue /></SelectTrigger>
          <SelectContent>
            {ACTIVE_STORES.map((store) => <SelectItem key={store.id} value={store.id}>{store.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <button onClick={() => navigate("/receipts")} data-testid="pos-receipts"
            className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200">
            <Receipt className="w-3.5 h-3.5" /><span className="hidden sm:inline">Receipts</span>
          </button>
          <button type="button" onClick={() => setShowParkedTickets(true)} data-testid="pos-saved-tickets"
            className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-full bg-amber-50 text-amber-800 hover:bg-amber-100">
            <FolderOpen className="w-3.5 h-3.5" /><span>Saved</span><span>({parkedTickets.length})</span>
          </button>
          {pending > 0 && (
            <button onClick={doSync} data-testid="pos-sync-btn"
              className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200">
              <RefreshCw className={`w-3.5 h-3.5 ${syncStatus === "syncing" ? "animate-spin" : ""}`} />{pending} queued
            </button>
          )}
          <div data-testid="pos-online-status" className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-full ${
            syncStatus === "error" ? "bg-red-100 text-red-700" : syncStatus === "syncing" ? "bg-sky-100 text-sky-700"
              : online ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}`}>
            {syncStatus === "error" ? <><AlertCircle className="w-3.5 h-3.5" />Sync Error</>
              : syncStatus === "syncing" ? <><RefreshCw className="w-3.5 h-3.5 animate-spin" />Syncing</>
              : online ? <><Wifi className="w-3.5 h-3.5" /><span className="hidden sm:inline">Online</span></>
              : <><CloudOff className="w-3.5 h-3.5" /><span className="hidden sm:inline">Offline</span></>}
          </div>
        </div>
        <div className="hidden xl:block text-sm text-slate-600">Cashier: <span className="font-semibold">{user?.name}</span></div>
        {shift && (
          <div className="flex items-center gap-2 pl-3 ml-1 border-l border-slate-200">
            <span data-testid="shift-banner" className="hidden 2xl:inline text-xs font-semibold px-2.5 py-1.5 rounded-full bg-emerald-100 text-emerald-700">
              Shift open · Opening {peso(shift.opening_cash)}
            </span>
            <button onClick={() => setShowClose(true)} data-testid="close-shift-btn"
              className="text-xs font-semibold px-2.5 py-1.5 rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200">Close Shift</button>
          </div>
        )}
      </div>

      <div className="flex-1 flex min-h-0">
        {/* Categories */}
        <div className="w-44 bg-white border-r border-slate-200 overflow-y-auto py-2 shrink-0 hidden 2xl:block">
          <button onClick={() => setCat("all")} data-testid="cat-all"
            className={`w-full text-left px-4 py-2.5 text-sm font-medium ${cat === "all" ? "bg-primary/10 text-primary border-r-2 border-primary" : "text-slate-600 hover:bg-slate-50"}`}>All Items</button>
          <button onClick={() => setCat("favorites")} data-testid="cat-favorites"
            className={`w-full flex items-center gap-2 text-left px-4 py-2.5 text-sm font-semibold ${cat === "favorites" ? "bg-amber-50 text-amber-800 border-r-2 border-amber-500" : "text-slate-700 hover:bg-amber-50"}`}>
            <Star className="w-4 h-4" />Favorites
          </button>
          {categories.map((c) => (
            <button key={c.id} onClick={() => setCat(c.id)} data-testid={`cat-${c.shelf_code}`}
              className={`w-full text-left px-4 py-2.5 text-sm font-medium ${cat === c.id ? "bg-primary/10 text-primary border-r-2 border-primary" : "text-slate-600 hover:bg-slate-50"}`}>
              <span className="text-[10px] font-mono text-slate-400 mr-1">{c.shelf_code}</span>{c.name.split(" / ")[0]}
            </button>
          ))}
        </div>

        {/* Products */}
        <div className="flex-1 flex flex-col min-w-0">
          <div className="p-3 bg-white border-b border-slate-200">
            <div className="flex flex-wrap gap-2">
              <Select value={cat} onValueChange={setCat}>
                <SelectTrigger className="w-full sm:w-44 h-10 2xl:hidden" data-testid="pos-category-select">
                  <SelectValue placeholder="All Items" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Items</SelectItem>
                  <SelectItem value="favorites">⭐ Favorites (Best Sellers)</SelectItem>
                  {categories.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.shelf_code ? `${c.shelf_code} · ` : ""}{c.name.split(" / ")[0]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input ref={searchRef} autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onSearchKey}
                  onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.currentTarget.select()}
                  data-testid="pos-search" placeholder="Scan barcode or search name, generic, SKU… (Enter to add)"
                  className="w-full pl-9 pr-9 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30" />
                <Barcode className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-slate-300" />
              </div>
              {q.trim() && (
                <button type="button" onClick={() => setShowUnavailable(true)}
                  data-testid="record-unavailable-item"
                  className="inline-flex items-center gap-1.5 px-3 rounded-lg border border-primary/30 bg-primary/5 text-primary text-sm font-semibold hover:bg-primary/10">
                  <ClipboardPlus className="w-4 h-4" />Record unavailable
                </button>
              )}
              {cart.length > 0 && (
                <button type="button" onClick={openSaveTicketDialog} disabled={ticketBusy || !online}
                  data-testid="save-ticket-toolbar"
                  aria-label={ticketBusy ? "Saving ticket" : "Save ticket"} title={ticketBusy ? "Saving ticket…" : "Save ticket"}
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 disabled:opacity-40">
                  {ticketBusy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <BookmarkPlus className="h-4 w-4" />}
                </button>
              )}
              <button type="button" onClick={() => setMobileCartOpen(true)} data-testid="open-mobile-cart"
                className="lg:hidden relative inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-3 text-sm font-bold text-white">
                <ShoppingCart className="h-4 w-4" /> Ticket
                {cart.length > 0 && <span className="rounded-full bg-white px-1.5 py-0.5 text-[10px] text-primary">{cart.reduce((sum, item) => sum + item.qty, 0)}</span>}
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-3">
            {cat === "favorites" && !q.trim() && (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3" data-testid="favorites-toolbar">
                <div>
                  <div className="flex items-center gap-2 font-bold text-amber-900"><Star className="h-4 w-4" />Favorites · Best Sellers</div>
                  <div className="mt-1 text-xs text-amber-800">Most purchased products by units sold, after refunds, at this store.</div>
                  {favoritesError && <div className="mt-1 text-xs font-semibold text-amber-900">
                    Unable to refresh. Showing saved favorites if available.
                  </div>}
                </div>
                <div className="flex items-center gap-1 rounded-lg border border-amber-200 bg-white p-1" aria-label="Best sellers period">
                  {[7, 30, 90].map((days) => (
                    <button type="button" key={days} onClick={() => setFavoriteDays(days)}
                      data-testid={`favorites-days-${days}`} aria-pressed={favoriteDays === days}
                      className={`rounded-md px-3 py-1.5 text-xs font-bold ${favoriteDays === days ? "bg-primary text-white" : "text-slate-600 hover:bg-slate-100"}`}>
                      {days} days
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-3">
              {filtered.map((p) => {
                const onHand = levels[p.id] ?? 0;
                const components = p.product_type === "PROMO"
                  ? Object.entries(getInventoryRequirements([{ product_id: p.id, qty: 1 }], productsById))
                    .filter(([, required]) => required > 0)
                  : [];
                const available = components.length
                  ? Math.min(onHand, ...components.map(([id, required]) =>
                    Math.floor((Number(levels[id] || 0) - Number(reservedStock[id] || 0) - Number(currentCartStock[id] || 0)) / required + 1e-9)))
                  : onHand - Number(reservedStock[p.id] || 0) - Number(currentCartStock[p.id] || 0);
                const stk = Math.max(0, Number(available.toFixed(2)));
                const margin = productMargin(p, productsById);
                return (
                  <button key={p.id} onClick={() => addToCart(p)} data-testid={`product-tile-${p.id}`}
                    title={p.name}
                    className="text-left bg-white border border-slate-200 rounded-xl p-3.5 hover:border-primary hover:shadow-md transition-all active:scale-[0.98]">
                    <div className="flex items-start justify-between">
                      <span className="text-[10px] font-mono text-slate-400">{p.shelf_code}</span>
                      <span className={`text-[10px] font-bold px-1.5 rounded ${stk <= 0 ? "bg-red-100 text-red-600" : stk <= p.reorder_level ? "bg-amber-100 text-amber-600" : "bg-emerald-100 text-emerald-600"}`}>{stk} {p.uom} available</span>
                    </div>
                    <div className="text-base font-semibold text-slate-800 leading-snug mt-2 line-clamp-3 min-h-[4rem] break-words">{p.name}</div>
                    <div className="text-sm text-slate-400 mt-1 min-h-5">{p.strength}</div>
                    {cat === "favorites" && !q.trim() && <div className="mt-1 text-xs font-semibold text-amber-700">Sold {p.favorite_qty_sold} units in {favoriteDays} days</div>}
                    <div className="flex flex-wrap items-end justify-between gap-x-2 gap-y-1 mt-1.5">
                      <span className="text-primary text-lg font-bold">{p.open_price ? "Open price" : peso(p.price)}</span>
                      <span data-testid={`product-margin-${p.id}`}
                        title="Gross margin before discounts: (selling price − cost) ÷ selling price"
                        className={`text-xs font-semibold whitespace-nowrap ${margin !== null && margin <= 0 ? "text-red-600" : "text-slate-600"}`}>
                        Margin {margin === null ? "—" : `${margin.toFixed(1)}%`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
            {!filtered.length && <div className="text-center py-16 text-slate-400">{cat === "favorites" && !q.trim() ? (favoritesLoading ? "Loading best sellers…" : favoritesError && !favoriteRows ? "No saved favorites for this store and period." : `No best sellers in the last ${favoriteDays} days for active products at this store.`) : "No products match. Use “Record unavailable” to save the customer's request."}</div>}
          </div>
        </div>

        {/* Cart */}
        {mobileCartOpen && <button type="button" aria-label="Close ticket" className="fixed inset-0 z-40 bg-slate-900/40 lg:hidden" onClick={() => setMobileCartOpen(false)} />}
        <div className={`${mobileCartOpen ? "fixed inset-y-0 right-0 z-50 flex w-[min(92vw,380px)] shadow-2xl" : "hidden"} lg:static lg:z-auto lg:flex lg:w-[320px] 2xl:w-[360px] bg-white border-l border-slate-200 flex-col shrink-0`}>
          <div className="p-4 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2 font-heading font-bold text-slate-800"><ShoppingCart className="w-5 h-5 text-primary" />Current Ticket</div>
            <div className="flex items-center gap-3">
              {cart.length > 0 && <button onClick={() => { setCart([]); setActiveParkedTicketId(null); }} className="text-xs text-red-500 hover:underline" data-testid="clear-cart">Clear</button>}
              <button type="button" onClick={() => setMobileCartOpen(false)} aria-label="Close ticket" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 lg:hidden"><X className="h-5 w-5" /></button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            {cart.length === 0 && <div className="text-center py-20 text-slate-300"><ShoppingCart className="w-12 h-12 mx-auto mb-2" /><p className="text-sm">Cart is empty</p></div>}
            {cart.map((i) => (
              <div key={i.product_id} className="bg-slate-50 rounded-lg p-2.5" data-testid={`cart-item-${i.product_id}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm font-medium text-slate-800 leading-tight">{i.name}</div>
                  <button onClick={() => removeItem(i.product_id)} className="text-slate-400 hover:text-red-500"><X className="w-4 h-4" /></button>
                </div>
                <div className="flex items-center justify-between mt-2">
                  <div className="flex items-center gap-1.5">
                    <button onClick={() => setQty(i.product_id, -1)} className="w-7 h-7 rounded-md bg-white border border-slate-200 flex items-center justify-center hover:bg-slate-100"><Minus className="w-3.5 h-3.5" /></button>
                    <input type="number" min="1" step="1" inputMode="numeric"
                      value={qtyDrafts[i.product_id] ?? i.qty}
                      onFocus={(e) => { setQtyDrafts((current) => ({ ...current, [i.product_id]: String(i.qty) })); e.currentTarget.select(); }}
                      onChange={(e) => setQtyDrafts((current) => ({ ...current, [i.product_id]: e.target.value }))}
                      onBlur={(e) => {
                        const raw = e.currentTarget.value;
                        setQtyDrafts((current) => { const next = { ...current }; delete next[i.product_id]; return next; });
                        if (raw.trim() && Number.isInteger(Number(raw)) && Number(raw) >= 1) setQtyAbs(i.product_id, raw);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
                        if (e.key === "Escape") {
                          e.currentTarget.value = String(i.qty);
                          setQtyDrafts((current) => { const next = { ...current }; delete next[i.product_id]; return next; });
                          e.currentTarget.blur();
                        }
                      }}
                      onWheel={(e) => e.currentTarget.blur()}
                      className="w-10 text-center text-sm border border-slate-200 rounded-md py-1" data-testid={`qty-${i.product_id}`} />
                    <button onClick={() => setQty(i.product_id, 1)} className="w-7 h-7 rounded-md bg-white border border-slate-200 flex items-center justify-center hover:bg-slate-100"><Plus className="w-3.5 h-3.5" /></button>
                  </div>
                  <div className="text-right">
                    {i.open_price ? (
                      <label className="block text-[10px] font-semibold uppercase text-slate-500">Unit price
                        <input type="number" min="0" step="0.01" inputMode="decimal" value={i.unit_price}
                          onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.currentTarget.select()}
                          onChange={(e) => setUnitPrice(i.product_id, e.target.value)}
                          onWheel={(e) => e.currentTarget.blur()}
                          className="mt-1 w-24 rounded-md border border-primary/40 bg-white px-2 py-1 text-right text-sm font-semibold"
                          data-testid={`open-price-${i.product_id}`} aria-label={`Selling price for ${i.name}`} />
                      </label>
                    ) : <div className="text-xs text-slate-400">{peso(i.unit_price)}</div>}
                    <div className="text-sm font-bold text-slate-800">{peso((Number(i.unit_price) || 0) * i.qty)}</div>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="p-4 border-t border-slate-200 bg-white">
            <div className="flex justify-between text-sm mb-1"><span className="text-slate-500">Subtotal</span><span className="font-semibold" data-testid="cart-subtotal">{peso(subtotal)}</span></div>
            <div className="flex justify-between text-sm mb-3"><span className="text-slate-500">Items</span><span className="font-semibold">{cart.reduce((s, i) => s + i.qty, 0)}</span></div>
            <button type="button" onClick={printCurrentTicket} disabled={!cart.length}
              data-testid="print-current-ticket" className="w-full mb-2 py-2.5 rounded-xl border border-slate-300 text-slate-700 font-semibold hover:bg-slate-50 disabled:opacity-40">
              <Printer className="w-4 h-4 inline mr-1" />Print Ticket
            </button>
            <button type="button" onClick={openSaveTicketDialog} disabled={!cart.length || ticketBusy || !online}
              data-testid="save-ticket" className="w-full mb-2 py-2.5 rounded-xl border border-amber-300 bg-amber-50 text-amber-900 font-semibold hover:bg-amber-100 disabled:opacity-40">
              <BookmarkPlus className="w-4 h-4 inline mr-1" />{ticketBusy ? "Saving…" : "Save Ticket"}
            </button>
            <button onClick={() => { setCheckout(true); setMobileCartOpen(false); }}
              disabled={!cart.length || !shift || cart.some((item) => item.open_price && !(Number(item.unit_price) > 0))}
              data-testid="checkout-btn"
              className="w-full py-3.5 rounded-xl bg-primary text-white font-bold text-lg hover:bg-teal-800 transition-colors active:scale-[0.99] disabled:opacity-40">
              {!shift ? "Start Shift to Charge" : cart.some((item) => item.open_price && !(Number(item.unit_price) > 0)) ? "Enter item price" : `Charge ${peso(subtotal)}`}
            </button>
          </div>
        </div>
      </div>

      {checkout && (
        <CheckoutDialog
          open={checkout} onClose={() => setCheckout(false)} cart={cart} storeId={storeId} shiftId={shift?.id}
          customers={customers} settings={settings} cashierName={user?.name} parkedTicketId={activeParkedTicketId}
          onOfflineQueued={() => setPending(queueCount())}
          onComplete={(sale) => {
            if (activeParkedTicketId) {
              // The backend removes the parked ticket with the sale. Offline queued
              // sales carry the same ID and remove it when they sync.
              setParkedTickets((old) => old.filter((t) => t.id !== activeParkedTicketId));
              setActiveParkedTicketId(null);
            }
            setLastSale(sale); setCart([]); setQ(""); setCheckout(false); setMobileCartOpen(false); refreshLevels(); setFavoritesVersion((version) => version + 1);
            if (!settings?.printing?.auto_print_receipt) openCashDrawerForSale(sale, settings);
            toast.success(sale._offline ? `Sale queued offline (${sale.number})` : `Sale ${sale.number} completed`);
          }}
        />
      )}
      {showUnavailable && (
        <UnavailableItemDialog
          initialName={q} storeId={storeId} online={online}
          onClose={() => setShowUnavailable(false)}
          onSaved={() => { setShowUnavailable(false); setQ(""); searchRef.current?.focus(); }}
        />
      )}
      {showTicketNameDialog && <Dialog open onOpenChange={(open) => { if (!open && !ticketBusy) setShowTicketNameDialog(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Name this ticket</DialogTitle></DialogHeader>
          <label className="block text-sm font-medium text-slate-700" htmlFor="saved-ticket-name">Ticket name <span className="font-normal text-slate-400">(optional)</span></label>
          <input id="saved-ticket-name" value={ticketName} maxLength={80} autoFocus
            onChange={(e) => setTicketName(e.target.value)} onFocus={(e) => e.currentTarget.select()}
            placeholder="e.g. Customer name or prescription number"
            className="w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
            data-testid="saved-ticket-name" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowTicketNameDialog(false)} disabled={ticketBusy}>Cancel</Button>
            <Button onClick={saveTicket} disabled={ticketBusy || !cart.length || !online} data-testid="confirm-save-ticket">
              {ticketBusy ? "Saving…" : "Save Ticket"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {showParkedTickets && <ParkedTicketsDialog tickets={parkedTickets} busy={ticketBusy} hasCurrentCart={cart.length > 0}
        onResume={resumeTicket} onPrint={(ticket) => {
          if (!printThermalTicket(ticket, settings)) toast.error("Could not prepare the ticket for printing");
        }} onDelete={deleteParkedTicket} onClose={() => setShowParkedTickets(false)} onRefresh={loadParkedTickets} />}
      {lastSale && <ReceiptDialog sale={lastSale} settings={settings} onClose={() => setLastSale(null)} />}
      {!shiftLoading && !shift && <ShiftStartOverlay online={online} storeId={storeId} onOpened={(sh) => { setShift(sh); cacheShift(sh); }} />}
      {showClose && shift && <ShiftCloseDialog shift={shift} pending={pending} onClose={() => setShowClose(false)} onClosed={finishClosedShift} />}
    </div>
  );
}

function ParkedTicketsDialog({ tickets, busy, hasCurrentCart, onResume, onPrint, onDelete, onClose, onRefresh }) {
  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="max-w-xl">
        <DialogHeader><DialogTitle>Saved Tickets</DialogTitle></DialogHeader>
        {hasCurrentCart && <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-800">
          Save or clear the current ticket before resuming another.
        </div>}
        <div className="max-h-[60vh] overflow-y-auto space-y-2">
          {tickets.map((ticket) => {
            const total = (ticket.items || []).reduce((sum, item) => sum + Number(item.unit_price || 0) * Number(item.qty || 0), 0);
            const count = (ticket.items || []).reduce((sum, item) => sum + Number(item.qty || 0), 0);
            return (
              <div key={ticket.id} className="rounded-lg border border-slate-200 p-3 flex flex-wrap items-center gap-3" data-testid={`parked-ticket-${ticket.id}`}>
                <div className="flex-1 min-w-[180px]">
                  <div className="font-semibold text-slate-800">{ticket.ticket_name || `Ticket · ${fmtDate(ticket.created_at)}`}</div>
                  <div className="text-xs text-slate-500">{count} item(s) · {peso(total)} · Saved by {ticket.created_by_name || "Cashier"}</div>
                  <div className="text-xs text-slate-400 mt-1 line-clamp-2">{(ticket.items || []).map((item) => `${item.name} × ${item.qty}`).join(", ")}</div>
                </div>
                <Button size="sm" variant="outline" onClick={() => onPrint(ticket)} data-testid={`print-ticket-${ticket.id}`}><Printer className="w-3.5 h-3.5 mr-1" />Print</Button>
                <Button size="sm" onClick={() => onResume(ticket)} disabled={busy || hasCurrentCart} data-testid={`resume-ticket-${ticket.id}`}>Resume</Button>
                <Button size="sm" variant="outline" onClick={() => onDelete(ticket)} disabled={busy} className="text-red-600" data-testid={`delete-ticket-${ticket.id}`}>Delete</Button>
              </div>
            );
          })}
          {!tickets.length && <div className="py-12 text-center text-sm text-slate-400">No saved tickets for this store.</div>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onRefresh} disabled={busy}>Refresh</Button>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UnavailableItemDialog({ initialName, storeId, online, onClose, onSaved }) {
  const [itemName, setItemName] = useState(initialName.trim());
  const [quantity, setQuantity] = useState("1");
  const [customerName, setCustomerName] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!itemName.trim()) { toast.error("Enter the requested item name"); return; }
    const qty = Number(quantity);
    if (!isFinite(qty) || qty <= 0) { toast.error("Quantity must be greater than zero"); return; }
    if (!online) { toast.error("Connect to the server before recording this request"); return; }
    setBusy(true);
    try {
      await api.post("/pos/unavailable-items", {
        store_id: storeId, item_name: itemName, quantity: qty,
        customer_name: customerName, notes,
      });
      toast.success(`Recorded request for ${itemName.trim()}`);
      onSaved();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Could not record the requested item");
    } finally { setBusy(false); }
  };
  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="max-w-md" data-testid="unavailable-item-dialog">
        <DialogHeader><DialogTitle>Record Unavailable Item</DialogTitle></DialogHeader>
        <p className="text-sm text-slate-500">Save what the customer requested so it can be reviewed for ordering.</p>
        <div className="space-y-3">
          <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Requested item</span>
            <input value={itemName} onChange={(e) => setItemName(e.target.value)} autoFocus data-testid="unavailable-item-name"
              className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" /></label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label><span className="text-[11px] font-bold uppercase text-slate-500">Quantity</span>
              <input type="number" min="0.01" step="any" value={quantity} onChange={(e) => setQuantity(e.target.value)}
                data-testid="unavailable-item-quantity" className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" /></label>
            <label><span className="text-[11px] font-bold uppercase text-slate-500">Customer (optional)</span>
              <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} data-testid="unavailable-item-customer"
                className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" /></label>
          </div>
          <label className="block"><span className="text-[11px] font-bold uppercase text-slate-500">Notes (optional)</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} data-testid="unavailable-item-notes"
              className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm resize-none" /></label>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy || !online} data-testid="save-unavailable-item" className="bg-primary hover:bg-teal-800">
            {busy ? "Saving…" : "Save Request"}
          </Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ShiftStartOverlay({ online, storeId, onOpened }) {
  const [cash, setCash] = useState("0");
  const [busy, setBusy] = useState(false);
  const start = async () => {
    const oc = Number(cash);
    if (cash === "" || !isFinite(oc) || oc < 0) { toast.error("Opening cash must be 0 or a positive amount"); return; }
    setBusy(true);
    try {
      const { data } = await api.post("/pos/shifts/open", { store_id: storeId, register_id: "reg_1", opening_cash: oc });
      toast.success("Shift opened"); onOpened(data);
    } catch (e) { toast.error(e.response?.data?.detail || "Could not open shift"); } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" data-testid="shift-start-overlay">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6">
        <h2 className="font-heading font-extrabold text-xl text-slate-900">Start Shift</h2>
        <p className="text-sm text-slate-500 mt-1">Enter your opening cash float to begin selling. Enter 0 if you have no cash float.</p>
        {!online ? (
          <div className="mt-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-700" data-testid="shift-offline-msg">
            You're offline. Connect to the internet to start your shift.
          </div>
        ) : (
          <>
            <label className="block mt-4"><span className="text-[11px] font-bold uppercase text-slate-500">Opening Cash (₱)</span>
              <input type="number" min={0} step="0.01" value={cash} onChange={(e) => setCash(e.target.value)} data-testid="opening-cash-input" autoFocus
                className="w-full mt-1 px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-lg font-semibold focus:outline-none focus:ring-2 focus:ring-primary/30" /></label>
            <button onClick={start} disabled={busy} data-testid="start-shift-btn"
              className="w-full mt-5 py-3 rounded-xl bg-primary text-white font-bold hover:bg-teal-800 disabled:opacity-50">{busy ? "Opening…" : "Start Shift"}</button>
          </>
        )}
      </div>
    </div>
  );
}

function ShiftCloseDialog({ shift, pending, onClose, onClosed }) {
  const [counted, setCounted] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const printSummary = () => {
    if (!result) return;
    const w = window.open("", "_blank", "width=420,height=700");
    if (!w) { toast.error("Allow pop-ups to print the shift summary"); return; }
    const differenceLabel = result.difference === 0 ? "Balanced" : result.difference > 0 ? "Overage" : "Shortage";
    const rows = [
      ["Transactions", result.transaction_count],
      ["Total Sales", peso(result.sales_total)],
      ["Opening Cash", peso(result.opening_cash)],
      ["Cash Sales", peso(result.cash_sales)],
      ["Cash In", peso(result.cash_in)],
      ["Cash Out", `-${peso(result.cash_out)}`],
      ["Cash Refunds", `-${peso(result.refunds_total)}`],
      ["Expected Cash", peso(result.expected_cash)],
      ["Counted Cash", peso(result.counted_cash)],
      [differenceLabel, peso(Math.abs(result.difference))],
    ];
    const pre = w.document.createElement("pre");
    pre.style.cssText = "font:12px monospace;width:310px;white-space:pre-wrap;line-height:1.5";
    pre.textContent = [
      "KDPLUS PHARMACY", "SHIFT SALES SUMMARY", "------------------------------",
      `Shift: ${result.id}`, `Cashier: ${result.employee_name || result.closed_by || "—"}`,
      `Opened: ${fmtDate(result.opened_at)}`, `Closed: ${fmtDate(result.closed_at)}`,
      "------------------------------",
      ...rows.map(([label, value]) => `${String(label).padEnd(18)}${value}`),
      "------------------------------",
    ].join("\n");
    w.document.body.appendChild(pre);
    w.focus(); w.print(); w.close();
  };
  const close = async () => {
    if (pending > 0) { toast.error("Sync queued sales before closing the shift"); return; }
    const cc = Number(counted);
    if (counted === "" || !isFinite(cc) || cc < 0) { toast.error("Enter the counted cash amount"); return; }
    setBusy(true);
    try {
      const { data } = await api.post("/pos/shifts/close", { shift_id: shift.id, counted_cash: cc });
      setResult(data);
    } catch (e) { toast.error(e.response?.data?.detail || "Could not close shift"); } finally { setBusy(false); }
  };
  return (
    <Dialog open={true} onOpenChange={result ? onClosed : onClose}>
      <DialogContent className="max-w-md" data-testid="shift-close-dialog">
        <DialogHeader><DialogTitle>{result ? "Shift Closed" : "Close Shift"}</DialogTitle></DialogHeader>
        {!result ? (
          <>
            <div className="text-sm text-slate-500">Opening cash: <b className="text-slate-700">{peso(shift.opening_cash)}</b></div>
            {pending > 0 && <div className="mt-3 text-xs text-amber-700 bg-amber-50 rounded p-2">{pending} offline sale(s) must sync before this shift can close.</div>}
            <label className="block mt-3"><span className="text-[11px] font-bold uppercase text-slate-500">Counted Cash in Drawer (₱)</span>
              <input type="number" min={0} step="0.01" value={counted} onChange={(e) => setCounted(e.target.value)} data-testid="counted-cash-input" autoFocus
                className="w-full mt-1 px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-lg font-semibold focus:outline-none focus:ring-2 focus:ring-primary/30" /></label>
            <DialogFooter className="mt-4"><Button variant="outline" onClick={onClose}>Cancel</Button>
              <Button onClick={close} disabled={busy || pending > 0} data-testid="confirm-close-shift" className="bg-primary hover:bg-teal-800">{busy ? "Closing…" : "Close & Reconcile"}</Button></DialogFooter>
          </>
        ) : (
          <div className="space-y-1.5 text-sm" data-testid="shift-recon">
            {[["Transactions", result.transaction_count, false, false], ["Total Sales", result.sales_total, false, true],
              ["Opening Cash", result.opening_cash, false, true], ["Cash Sales", result.cash_sales, false, true], ["Cash In", result.cash_in, false, true],
              ["Cash Out", result.cash_out, true, true], ["Cash Refunds", result.refunds_total, true, true], ["Expected Cash", result.expected_cash, false, true],
              ["Counted Cash", result.counted_cash, false, true]].map(([k, v, neg, money]) => (
              <div key={k} className="flex justify-between"><span className="text-slate-500">{k}</span><span className="font-semibold">{neg && v ? "-" : ""}{money ? peso(v) : v}</span></div>
            ))}
            <div className={`flex justify-between pt-2 mt-1 border-t font-bold ${result.difference === 0 ? "text-slate-800" : result.difference > 0 ? "text-emerald-600" : "text-red-600"}`}>
              <span>{result.difference === 0 ? "Balanced" : result.difference > 0 ? "Overage" : "Shortage"}</span>
              <span data-testid="shift-difference">{peso(Math.abs(result.difference))}</span>
            </div>
            <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-center text-xs font-semibold text-slate-500">
              Shift closed successfully. Print the summary if needed, then select Done to sign out.
            </div>
            <DialogFooter className="mt-3 gap-2">
              <Button variant="outline" onClick={printSummary} data-testid="print-shift-summary"><Printer className="w-4 h-4 mr-1" />Print Summary</Button>
              <Button onClick={onClosed} className="bg-primary hover:bg-teal-800" data-testid="shift-done-btn">Done</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CheckoutDialog({ open, onClose, cart, storeId, shiftId, customers, settings, cashierName, parkedTicketId, onComplete, onOfflineQueued }) {
  const [discountType, setDiscountType] = useState("REGULAR");
  const [customerId, setCustomerId] = useState("");
  const [orderDiscount, setOrderDiscount] = useState("");
  const [discountSchemeId, setDiscountSchemeId] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [spName, setSpName] = useState("");
  const [payments, setPayments] = useState([{
    method: "Cash", amount: cart.reduce((sum, item) => sum + item.unit_price * item.qty, 0).toFixed(2),
  }]);
  const [eligibleQty, setEligibleQty] = useState(() => Object.fromEntries(
    cart.map((i) => [i.product_id, i.discount_eligible !== false ? i.qty : 0])));
  const [busy, setBusy] = useState(false);

  const vatRate = (settings?.tax?.vat_rate || 12) / 100;
  const spPct = (settings?.senior_pwd?.discount_pct || 20) / 100;
  const gross = cart.reduce((s, i) => s + i.unit_price * i.qty, 0);
  const todayManila = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
  const activeSchemes = (settings?.discount_schemes || []).filter((scheme) => scheme.enabled !== false
    && (!scheme.start_date || todayManila >= scheme.start_date)
    && (!scheme.end_date || todayManila <= scheme.end_date));
  const selectedScheme = discountType === "REGULAR" ? activeSchemes.find((scheme) => scheme.id === discountSchemeId) : null;
  const discountTypeSelection = selectedScheme ? `SCHEME:${selectedScheme.id}` : discountType;
  const selectedProducts = new Set(selectedScheme?.product_ids || []);
  const schemeEligibleSubtotal = selectedScheme
    ? cart.reduce((sum, item) => {
      if (selectedProducts.size && !selectedProducts.has(item.product_id)) return sum;
      const eligible = Math.min(item.qty, Math.max(0, Number(eligibleQty[item.product_id]) || 0));
      return sum + item.unit_price * eligible;
    }, 0)
    : 0;
  const schemeMinimum = Number(selectedScheme?.min_subtotal || 0);
  const schemeMinimumMet = !selectedScheme || schemeEligibleSubtotal >= schemeMinimum;
  const schemeFirstDiscount = selectedScheme && schemeMinimumMet && selectedScheme.discount_type === "PERCENT"
    ? schemeEligibleSubtotal * Number(selectedScheme.value || 0) / 100 : 0;
  const schemeAdditionalDiscount = selectedScheme && schemeMinimumMet && selectedScheme.discount_type === "PERCENT"
    ? (schemeEligibleSubtotal - schemeFirstDiscount) * Number(selectedScheme.additional_percent || 0) / 100 : 0;
  const schemeDiscount = selectedScheme && schemeMinimumMet
    ? selectedScheme.discount_type === "PERCENT"
      ? schemeFirstDiscount + schemeAdditionalDiscount
      : Math.min(schemeEligibleSubtotal, Number(selectedScheme.value || 0))
    : 0;

  // preview totals
  let total = gross, vatExempt = 0, spDisc = 0, vatAmt = 0;
  if (discountType === "SENIOR" || discountType === "PWD") {
    let net = 0;
    cart.forEach((i) => {
      const line = i.unit_price * i.qty;
      const eq = Math.min(i.qty, Math.max(0, Number(eligibleQty[i.product_id]) || 0));
      const eligibleGross = i.qty > 0 ? line * eq / i.qty : 0;
      const regularGross = line - eligibleGross;
      const eligibleNet = i.tax_mode === "VAT" ? eligibleGross / (1 + vatRate) : eligibleGross;
      vatExempt += eligibleGross - eligibleNet;
      spDisc += eligibleNet * spPct;
      net += eligibleNet * (1 - spPct) + regularGross;
      if (i.tax_mode === "VAT") vatAmt += regularGross - regularGross / (1 + vatRate);
    });
    total = net;
  } else {
    const regularDiscount = selectedScheme ? schemeDiscount : Number(orderDiscount || 0);
    if (regularDiscount) total = Math.max(0, gross - regularDiscount);
    cart.forEach((i) => { const line = i.unit_price * i.qty; if (i.tax_mode === "VAT") vatAmt += line - line / (1 + vatRate); });
  }

  const paid = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const change = paid - total;
  const cashSuggestions = suggestedCashAmounts(total);

  const addPayment = () => setPayments((p) => [...p, { method: "GCash", amount: "" }]);
  const updPayment = (idx, key, val) => setPayments((p) => p.map((x, i) => (i === idx ? { ...x, [key]: val } : x)));
  const removePayment = (idx) => setPayments((p) => p.filter((_, i) => i !== idx));
  const fillExact = () => setPayments([{ method: payments[0].method, amount: total.toFixed(2) }]);
  const fillCashAmount = (amount) => setPayments([{ method: "Cash", amount: Number(amount).toFixed(2) }]);
  const chooseDiscountScheme = (value) => {
    const nextId = value === "manual" ? "" : value;
    const nextScheme = activeSchemes.find((scheme) => scheme.id === nextId);
    const nextProducts = new Set(nextScheme?.product_ids || []);
    const nextEligibleQty = Object.fromEntries(cart.map((item) => [
      item.product_id,
      !nextProducts.size || nextProducts.has(item.product_id) ? item.qty : 0,
    ]));
    const eligibleSubtotal = nextScheme
      ? cart.reduce((sum, item) => sum + item.unit_price * (Number(nextEligibleQty[item.product_id]) || 0), 0)
      : 0;
    const minimumMet = !nextScheme || eligibleSubtotal >= Number(nextScheme.min_subtotal || 0);
    const firstDiscount = nextScheme && minimumMet && nextScheme.discount_type === "PERCENT"
      ? eligibleSubtotal * Number(nextScheme.value || 0) / 100 : 0;
    const discount = nextScheme && minimumMet
      ? nextScheme.discount_type === "PERCENT"
        ? firstDiscount + (eligibleSubtotal - firstDiscount) * Number(nextScheme.additional_percent || 0) / 100
        : Math.min(eligibleSubtotal, Number(nextScheme.value || 0))
      : 0;
    const nextTotal = Math.max(0, gross - discount);
    setPayments((current) => {
      const amount = Number(current[0]?.amount);
      const wasExact = current.length === 1 && (Math.abs(amount - total) < 0.001 || Math.abs(amount - gross) < 0.001);
      return wasExact ? [{ ...current[0], amount: nextTotal.toFixed(2) }] : current;
    });
    setDiscountSchemeId(nextId);
    if (nextScheme) setEligibleQty((current) => ({ ...current, ...nextEligibleQty }));
    if (nextId) setOrderDiscount("");
  };

  const submit = async () => {
    if (cart.some((item) => item.open_price && (!Number.isFinite(Number(item.unit_price)) || Number(item.unit_price) <= 0))) {
      toast.error("Enter a selling price greater than zero for every open-price item");
      return;
    }
    if (!shiftId) { toast.error("Open a shift before completing a sale"); return; }
    if (selectedScheme && !schemeMinimumMet) { toast.error(`Eligible items must total at least ${peso(schemeMinimum)} for this scheme`); return; }
    if (selectedScheme && schemeEligibleSubtotal <= 0) { toast.error("This scheme has no eligible items in the ticket"); return; }
    if ((discountType === "SENIOR" || discountType === "PWD") && (!idNumber.trim() || !spName.trim())) {
      toast.error("Enter the Senior/PWD ID number and cardholder name"); return;
    }
    if (paid + 0.001 < total) { toast.error("Insufficient payment"); return; }
    setBusy(true);
    const client_txn_id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
    const validPayments = payments.filter((p) => Number(p.amount) > 0).map((p) => ({ method: p.method, amount: Number(p.amount), reference: "" }));
    const body = {
      store_id: storeId, register_id: "reg_1", shift_id: shiftId,
      parked_ticket_id: parkedTicketId || null,
      items: cart.map((i) => {
        const eq = Math.min(i.qty, Math.max(0, Number(eligibleQty[i.product_id]) || 0));
        return { product_id: i.product_id, qty: i.qty,
          ...(i.open_price ? { unit_price: Number(i.unit_price) } : {}),
          discount_eligible: eq > 0, discount_eligible_qty: eq };
      }),
      payments: validPayments,
      // Scheme amounts are recomputed and validated by the backend; send only
      // the scheme ID so the client cannot override its saved discount value.
      discount_type: discountType, order_discount: selectedScheme ? 0 : Number(orderDiscount) || 0,
      discount_scheme_id: selectedScheme?.id || null,
      senior_pwd: (discountType !== "REGULAR") ? { id_number: idNumber, name: spName } : null,
      client_txn_id, customer_id: customerId || null,
    };
    const localSale = {
      number: "OFFLINE-" + String(Date.now()).slice(-8), cashier_name: cashierName,
      customer_name: customers.find((c) => c.id === customerId) ? `${customers.find((c) => c.id === customerId).first_name} ${customers.find((c) => c.id === customerId).last_name}` : null,
      items: cart.map((i) => ({ name: i.name, qty: i.qty, unit_price: Number(i.unit_price) || 0, line_gross: (Number(i.unit_price) || 0) * i.qty,
        discount_eligible: Number(eligibleQty[i.product_id]) > 0,
        discount_eligible_qty: Math.min(i.qty, Math.max(0, Number(eligibleQty[i.product_id]) || 0)) })),
      subtotal: gross, vat_exempt_amount: vatExempt, spwd_discount: spDisc, vat_amount: vatAmt,
      discount_total: discountType === "REGULAR" ? (selectedScheme ? schemeDiscount : Number(orderDiscount) || 0) + spDisc : spDisc,
      discount_scheme_name: selectedScheme?.name || null,
      total, payments: validPayments, change: change > 0 ? change : 0, _offline: true,
    };
    try {
      if (!navigator.onLine) throw { __offline: true };
      const { data } = await api.post("/pos/sales", body);
      onComplete(data);
    } catch (e) {
      const networkFail = e.__offline || !e.response; // offline or no server response
      if (networkFail) {
        enqueueSale(body, localSale);
        onOfflineQueued && onOfflineQueued();
        onComplete(localSale);
      } else {
        toast.error(e.response?.data?.detail || "Sale failed");
      }
    } finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Payment</DialogTitle></DialogHeader>
        <div className="space-y-4 max-h-[65vh] overflow-y-auto pr-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="text-[11px] font-bold uppercase text-slate-500">Discount Type</label>
              <Select value={discountTypeSelection} onValueChange={(value) => {
                if (value.startsWith("SCHEME:")) {
                  setDiscountType("REGULAR");
                  chooseDiscountScheme(value.slice("SCHEME:".length));
                  return;
                }
                setDiscountType(value);
                setDiscountSchemeId("");
                setEligibleQty(Object.fromEntries(cart.map((item) => [item.product_id,
                  item.discount_eligible !== false ? item.qty : 0])));
              }}>
                <SelectTrigger className="mt-1" data-testid="discount-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="REGULAR">Regular</SelectItem>
                  {activeSchemes.map((scheme) => <SelectItem key={scheme.id} value={`SCHEME:${scheme.id}`}>
                    {scheme.name} ({scheme.discount_type === "PERCENT" ? `${scheme.value}%${Number(scheme.additional_percent) > 0 ? `, then ${scheme.additional_percent}%` : ""}` : peso(scheme.value)})
                  </SelectItem>)}
                  <SelectItem value="SENIOR">Senior Citizen (VAT-exempt +20%)</SelectItem>
                  <SelectItem value="PWD">PWD (VAT-exempt +20%)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="text-[11px] font-bold uppercase text-slate-500">Customer</label>
              <Select value={customerId || "none"} onValueChange={(v) => setCustomerId(v === "none" ? "" : v)}>
                <SelectTrigger className="mt-1" data-testid="customer-select"><SelectValue placeholder="Walk-in" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Walk-in</SelectItem>
                  {customers.map((c) => <SelectItem key={c.id} value={c.id}>{c.first_name} {c.last_name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          {discountType !== "REGULAR" && (
            <div className="space-y-3 p-3 bg-teal-50 rounded-lg">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div><label className="text-[11px] font-bold uppercase text-slate-500">ID Number</label>
                  <input value={idNumber} onChange={(e) => setIdNumber(e.target.value)} data-testid="spwd-id" className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" placeholder="OSCA/PWD ID" /></div>
                <div><label className="text-[11px] font-bold uppercase text-slate-500">Name</label>
                  <input value={spName} onChange={(e) => setSpName(e.target.value)} data-testid="spwd-name" className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" placeholder="Cardholder name" /></div>
              </div>
            </div>
          )}

          {discountType === "REGULAR" && (
            <div className="space-y-3">
              {selectedScheme ? (
                <div className="p-3 bg-teal-50 rounded-lg">
                  {!schemeMinimumMet && <p className="text-xs text-amber-700">Eligible items need {peso(schemeMinimum)} minimum; current eligible subtotal is {peso(schemeEligibleSubtotal)}.</p>}
                  {schemeMinimumMet && schemeEligibleSubtotal <= 0 && <p className="text-xs text-amber-700">There are no eligible products in this ticket.</p>}
                  <p className="text-xs text-slate-600">{selectedScheme.discount_type === "PERCENT" && Number(selectedScheme.additional_percent) > 0 ? `Applies ${selectedScheme.value}% first, then ${selectedScheme.additional_percent}% to the remaining eligible amount. ` : ""}Choose which items and quantities receive this scheme discount.</p>
                </div>
              ) : (
                <div><label className="text-[11px] font-bold uppercase text-slate-500">Manual Order Discount (₱)</label>
                  <input type="number" min="0" step="0.01" value={orderDiscount} onChange={(e) => setOrderDiscount(e.target.value)} data-testid="order-discount" className="w-full mt-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" placeholder="0.00" /></div>
              )}
            </div>
          )}

          {(discountType !== "REGULAR" || selectedScheme) && (
            <div className="space-y-1.5 p-3 bg-teal-50 rounded-lg">
              <div className="text-[11px] font-bold uppercase text-slate-500 mb-1">
                Items eligible for {selectedScheme ? selectedScheme.name : "discount"}
              </div>
              {cart.map((i) => {
                const schemeAllowsProduct = !selectedScheme || !selectedProducts.size || selectedProducts.has(i.product_id);
                const discountTypeAllowsProduct = Boolean(selectedScheme) || i.discount_eligible !== false;
                const eligibleCount = Math.min(i.qty, Math.max(0, Number(eligibleQty[i.product_id]) || 0));
                const margin = Number(i.unit_price) > 0 && Number(i.average_cost) > 0
                  ? ((Number(i.unit_price) - Number(i.average_cost)) / Number(i.unit_price)) * 100
                  : null;
                return <label key={i.product_id} className={`flex items-center gap-2 text-sm bg-white/70 rounded px-2 py-1.5 ${!schemeAllowsProduct || !discountTypeAllowsProduct ? "opacity-50" : ""}`}>
                  <input type="checkbox" checked={eligibleCount > 0} disabled={!schemeAllowsProduct || !discountTypeAllowsProduct}
                    onChange={(e) => setEligibleQty((x) => ({ ...x, [i.product_id]: e.target.checked ? i.qty : 0 }))}
                    data-testid={`discount-eligible-${i.product_id}`} className="w-4 h-4 accent-teal-600" />
                  <span className="flex-1 min-w-0">
                    <span className="block truncate">{i.name}</span>
                    <span className="text-xs text-slate-500">Gross margin: {margin === null ? "—" : `${margin.toFixed(1)}%`}</span>
                  </span>
                  {i.qty > 1 && eligibleCount > 0 && <input type="number" min="0" max={i.qty} step="1"
                    value={eligibleQty[i.product_id]} onFocus={(e) => e.currentTarget.select()} onChange={(e) => setEligibleQty((x) => ({ ...x, [i.product_id]: e.target.value }))}
                    onClick={(e) => e.stopPropagation()} onWheel={(e) => e.currentTarget.blur()} data-testid={`discount-eligible-qty-${i.product_id}`}
                    className="w-16 px-2 py-1 border rounded text-right text-sm" title="Eligible quantity" />}
                  <span className="text-xs text-slate-500">of {i.qty}</span>
                </label>;
              })}
            </div>
          )}

          <div className="bg-slate-50 rounded-lg p-3 space-y-1 text-sm">
            <div className="flex justify-between"><span className="text-slate-500">Gross</span><span>{peso(gross)}</span></div>
            {discountType === "REGULAR" && selectedScheme && schemeFirstDiscount > 0 && <div className="flex justify-between text-slate-500"><span>Less {selectedScheme.value}% — {selectedScheme.name}</span><span>-{peso(schemeFirstDiscount)}</span></div>}
            {discountType === "REGULAR" && selectedScheme && schemeAdditionalDiscount > 0 && <div className="flex justify-between text-slate-500"><span>Less additional {selectedScheme.additional_percent}%</span><span>-{peso(schemeAdditionalDiscount)}</span></div>}
            {discountType === "REGULAR" && selectedScheme && selectedScheme.discount_type === "FIXED" && schemeDiscount > 0 && <div className="flex justify-between text-slate-500"><span>Less {selectedScheme.name}</span><span>-{peso(schemeDiscount)}</span></div>}
            {discountType === "REGULAR" && !selectedScheme && (Number(orderDiscount) || 0) > 0 && <div className="flex justify-between text-slate-500"><span>Less manual discount</span><span>-{peso(Number(orderDiscount))}</span></div>}
            {vatExempt > 0 && <div className="flex justify-between text-slate-500"><span>Less VAT exemption</span><span>-{peso(vatExempt)}</span></div>}
            {spDisc > 0 && <div className="flex justify-between text-slate-500"><span>Less Senior/PWD 20%</span><span>-{peso(spDisc)}</span></div>}
            <div className="flex justify-between text-lg font-bold text-slate-900 pt-1 border-t border-slate-200"><span>Total Due</span><span data-testid="checkout-total">{peso(total)}</span></div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1"><label className="text-[11px] font-bold uppercase text-slate-500">Payments (split allowed)</label>
              <div className="flex gap-2"><button onClick={fillExact} className="text-xs text-primary hover:underline" data-testid="exact-btn">Exact</button><button onClick={addPayment} className="text-xs text-accent hover:underline" data-testid="add-payment">+ Split</button></div></div>
            {payments.map((p, idx) => (
              <div key={idx} className="flex gap-2 mb-2">
                <Select value={p.method} onValueChange={(v) => updPayment(idx, "method", v)}>
                  <SelectTrigger className="w-36" data-testid={`pay-method-${idx}`}><SelectValue /></SelectTrigger>
                  <SelectContent>{PAY_METHODS.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent>
                </Select>
                <input type="text" inputMode="decimal" value={p.amount} onChange={(e) => updPayment(idx, "amount", e.target.value)}
                  onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.currentTarget.select()}
                  data-testid={`pay-amount-${idx}`} placeholder="0.00" className="flex-1 px-3 py-2 rounded-lg border border-slate-200 text-sm" />
                {payments.length > 1 && <button onClick={() => removePayment(idx)} className="text-slate-400 hover:text-red-500"><Trash2 className="w-4 h-4" /></button>}
              </div>
            ))}
            {payments.length === 1 && payments[0].method === "Cash" && (
              <div className="mb-2" data-testid="cash-suggestions">
                <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400 mb-1.5">Suggested cash received</div>
                <div className="grid grid-cols-5 gap-1.5">
                  {cashSuggestions.map((amount, index) => {
                    const selected = Math.abs((Number(payments[0].amount) || 0) - amount) < 0.001;
                    return <button type="button" key={amount} onClick={() => fillCashAmount(amount)}
                      data-testid={`cash-suggestion-${index}`}
                      className={`rounded-lg border px-1.5 py-2 text-xs font-semibold transition-colors ${selected
                        ? "border-primary bg-primary text-white"
                        : "border-slate-200 bg-slate-50 text-slate-700 hover:border-primary hover:text-primary"}`}>
                      {index === 0 ? "Exact" : peso(amount)}
                    </button>;
                  })}
                </div>
              </div>
            )}
            <div className="flex justify-between text-sm mt-1"><span className="text-slate-500">Tendered</span><span className="font-semibold">{peso(paid)}</span></div>
            <div className="flex justify-between text-sm"><span className="text-slate-500">Change</span><span className="font-bold text-emerald-600" data-testid="checkout-change">{peso(change > 0 ? change : 0)}</span></div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={busy} data-testid="confirm-payment" className="bg-primary hover:bg-teal-800">{busy ? "Processing…" : `Complete Sale`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReceiptDialog({ sale, settings, onClose }) {
  const biz = settings?.business || {};
  const autoPrintStarted = useRef(false);
  const print = (openDrawer = false) => {
    if (!printThermalReceipt(sale, settings, [], { openDrawer })) toast.error("Could not prepare the receipt for printing");
  };
  useEffect(() => {
    if (settings?.printing?.auto_print_receipt && !autoPrintStarted.current) {
      autoPrintStarted.current = true;
      print(true);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Dialog open={true} onOpenChange={onClose}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>Receipt {sale.number}</DialogTitle></DialogHeader>
        <div id="receipt-body" className="font-mono text-xs text-slate-800 space-y-0.5">
          <div className="text-center font-bold text-sm">{biz.receipt_header || "KDPLUS Pharmacy"}</div>
          <div className="text-center text-[10px]">{biz.address}</div>
          <div className="text-center text-[10px]">TIN {biz.tin}</div>
          <div className="border-t border-dashed border-slate-300 my-1" />
          <div>Receipt: {sale.number}</div>
          <div>Cashier: {sale.cashier_name}</div>
          {sale.customer_name && <div>Customer: {sale.customer_name}</div>}
          <div className="border-t border-dashed border-slate-300 my-1" />
          {sale.items.map((i, x) => (
            <div key={x}><div>{i.name}</div><div className="flex justify-between"><span>  {i.qty} x {peso(i.unit_price)}</span><span>{peso(i.line_gross)}</span></div></div>
          ))}
          <div className="border-t border-dashed border-slate-300 my-1" />
          <div className="flex justify-between"><span>Subtotal</span><span>{peso(sale.subtotal)}</span></div>
          {sale.vat_exempt_amount > 0 && <div className="flex justify-between"><span>VAT Exempt</span><span>-{peso(sale.vat_exempt_amount)}</span></div>}
          {sale.spwd_discount > 0 && <div className="flex justify-between"><span>Senior/PWD Disc</span><span>-{peso(sale.spwd_discount)}</span></div>}
          {sale.vat_amount > 0 && <div className="flex justify-between"><span>VAT (12%)</span><span>{peso(sale.vat_amount)}</span></div>}
          <div className="flex justify-between font-bold text-sm"><span>TOTAL</span><span>{peso(sale.total)}</span></div>
          {sale.payments.map((p, x) => <div key={x} className="flex justify-between"><span>{p.method}</span><span>{peso(p.amount)}</span></div>)}
          <div className="flex justify-between"><span>Change</span><span>{peso(sale.change)}</span></div>
          <div className="border-t border-dashed border-slate-300 my-1" />
          <div className="text-center text-[10px]">{biz.receipt_footer}</div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} data-testid="receipt-close">New Sale</Button>
          <Button onClick={() => print(false)} className="bg-primary hover:bg-teal-800" data-testid="receipt-print"><Printer className="w-4 h-4 mr-1" />Print</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
