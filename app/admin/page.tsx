"use client";

import { ConceptTrafficPanel } from "@/components/concept-traffic-panel"

import { type FormEvent, useEffect, useMemo, useState } from "react";
import { money } from "@/lib/money";
import { availableOrderTransitions, canCreatePaymentLink, getOrderMetrics, isPaidOrder, parseInventoryNumber } from "@/lib/adminOperations";

type OrderLine = {
  id: string;
  title: string;
  note: string;
  card_text: string;
  total: number | string;
  items: Array<{ title: string; brand?: string; price?: number; sku?: string; selectedVariant?: { title?: string; sku?: string } }>;
};

type AdminOrder = {
  id: string;
  order_number: string;
  status: string;
  total: number | string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  customer_address: string;
  customer_postcode: string;
  customer_city: string;
  delivery_method: string;
  recipient_name: string;
  delivery_address: string;
  delivery_postcode: string;
  delivery_city: string;
  requested_delivery_date: string;
  delivery_note: string;
  created_at: string;
  order_lines: OrderLine[];
};

type AdminCustomer = {
  id: string;
  email: string;
  name: string | null;
  phone: string | null;
  address: string | null;
  postcode: string | null;
  city: string | null;
  created_at: string;
};

type AdminProduct = {
  id: string;
  legacy_id: string | null;
  slug: string;
  title: string;
  brand: string;
  category: string;
  price: number | string;
  cost: number | string;
  stock: number;
  sku: string | null;
  variants?: AdminVariant[];
  giftbox_eligible: boolean;
  status: string;
  image_url: string | null;
  updated_at: string;
};

type AdminVariant = {
  id: string;
  title: string;
  sku: string;
  price: number;
  stock: number;
  status?: string;
};

type AdminActivity = {
  session_id: string;
  first_seen_at: string;
  last_seen_at: string;
  page_views: number;
  current_view: string | null;
  current_path: string | null;
  referrer: string | null;
  user_agent: string | null;
  cart_gift_count: number;
  cart_item_count: number;
  cart_total: number | string;
  cart_items: Array<{ title?: string; total?: number; products?: string[]; source?: string }>;
  cart_updated_at: string | null;
  checkout_started_at: string | null;
  converted_order_number: string | null;
  customer_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
};

type Customer = {
  key: string;
  id?: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  postcode: string;
  city: string;
  orders: AdminOrder[];
  total: number;
  latestOrder: string;
};

type AdminTab = "dashboard" | "orders" | "customers" | "inventory" | "activity";

const statusLabels: Record<string, string> = {
  new: "Ny",
  confirmed: "Bekræftet",
  paid: "Betalt",
  packed: "Pakket",
  sent: "Sendt",
  cancelled: "Annulleret"
};

const productStatusLabels: Record<string, string> = {
  draft: "Kladde",
  live: "Live",
  archived: "Arkiveret"
};

const statuses = Object.keys(statusLabels);
const productStatuses = Object.keys(productStatusLabels);


function formatDate(value: string) {
  if (!value) return "Ingen dato";
  return new Intl.DateTimeFormat("da-DK", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Copenhagen"
  }).format(new Date(value));
}

function minutesSince(value: string | null) {
  if (!value) return Number.POSITIVE_INFINITY;
  return Math.floor((Date.now() - new Date(value).getTime()) / 60000);
}

function relativeActivity(value: string | null) {
  const minutes = minutesSince(value);
  if (!Number.isFinite(minutes)) return "Ingen aktivitet";
  if (minutes < 1) return "Lige nu";
  if (minutes < 60) return `${minutes} min. siden`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} t. siden`;
  return `${Math.floor(hours / 24)} dage siden`;
}

function hasCart(activity: AdminActivity) {
  return Number(activity.cart_gift_count) > 0 || Number(activity.cart_item_count) > 0;
}

function isActiveVisitor(activity: AdminActivity) {
  return minutesSince(activity.last_seen_at) <= 10;
}

function isActiveCart(activity: AdminActivity) {
  return hasCart(activity) && !activity.converted_order_number && minutesSince(activity.last_seen_at) <= 30;
}

function isAbandonedCart(activity: AdminActivity) {
  return hasCart(activity) && !activity.converted_order_number && minutesSince(activity.last_seen_at) > 30;
}

function customerKey(order: AdminOrder) {
  return order.customer_email || order.customer_phone || order.customer_name || order.id;
}

function searchable(value: unknown) {
  return String(value || "").toLowerCase();
}

function productTotalStock(product: AdminProduct) {
  if (!product.variants?.length) return product.stock;
  return product.variants
    .filter((variant) => variant.status !== "archived")
    .reduce((sum, variant) => sum + (Number(variant.stock) || 0), 0);
}

function productHasLowStock(product: AdminProduct) {
  if (product.status !== "live") return false;
  if (!product.variants?.length) return product.stock <= 2;
  return product.variants.some((variant) => variant.status !== "archived" && variant.stock <= 2);
}

function orderContact(order: AdminOrder) {
  return [order.customer_email, order.customer_phone].filter(Boolean).join(" · ") || "Ingen kontaktoplysninger";
}

function orderAddress(street: string, postcode: string, city: string) {
  return [street, postcode, city].filter(Boolean).join(", ") || "Ingen adresse";
}

export default function AdminPage() {
  const [password, setPassword] = useState("");
  const [activeTab, setActiveTab] = useState<AdminTab>("dashboard");
  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [customerProfiles, setCustomerProfiles] = useState<AdminCustomer[]>([]);
  const [products, setProducts] = useState<AdminProduct[]>([]);
  const [activities, setActivities] = useState<AdminActivity[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState("");
  const [selectedCustomerKey, setSelectedCustomerKey] = useState("");
  const [selectedProductId, setSelectedProductId] = useState("");
  const [selectedActivityId, setSelectedActivityId] = useState("");
  const [orderSearch, setOrderSearch] = useState("");
  const [orderStatusFilter, setOrderStatusFilter] = useState("all");
  const [customerSearch, setCustomerSearch] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [productStatusFilter, setProductStatusFilter] = useState("all");
  const [activityFilter, setActivityFilter] = useState("all");
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isCreatingPayment, setIsCreatingPayment] = useState(false);
  const [paymentLinks, setPaymentLinks] = useState<Record<string, string>>({});
  const [savingOrderId, setSavingOrderId] = useState("");
  const [period, setPeriod] = useState(30);
  const [inventoryFilter, setInventoryFilter] = useState("all");
  const [inventoryDirty, setInventoryDirty] = useState(false);
  const [activityAvailable, setActivityAvailable] = useState(true);
  const [lastUpdated, setLastUpdated] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const customers = useMemo(() => {
    const grouped = new Map<string, Customer>();

    customerProfiles.forEach((profile) => {
      const key = profile.email || profile.phone || profile.id;
      grouped.set(key, {
        key,
        id: profile.id,
        name: profile.name || "Ukendt kunde",
        email: profile.email || "",
        phone: profile.phone || "",
        address: orderAddress(profile.address || "", profile.postcode || "", profile.city || ""),
        postcode: profile.postcode || "",
        city: profile.city || "",
        orders: [],
        total: 0,
        latestOrder: profile.created_at
      });
    });

    orders.forEach((order) => {
      const key = customerKey(order);
      const existing = grouped.get(key);
      const address = orderAddress(order.customer_address, order.customer_postcode, order.customer_city);

      if (existing) {
        existing.orders.push(order);
        existing.total += isPaidOrder(order.status) ? Number(order.total) || 0 : 0;
        if (new Date(order.created_at) > new Date(existing.latestOrder)) existing.latestOrder = order.created_at;
        return;
      }

      grouped.set(key, {
        key,
        name: order.customer_name || "Ukendt kunde",
        email: order.customer_email,
        phone: order.customer_phone,
        address,
        postcode: order.customer_postcode,
        city: order.customer_city,
        orders: [order],
        total: isPaidOrder(order.status) ? Number(order.total) || 0 : 0,
        latestOrder: order.created_at
      });
    });

    return Array.from(grouped.values()).sort((a, b) => new Date(b.latestOrder).getTime() - new Date(a.latestOrder).getTime());
  }, [orders, customerProfiles]);

  const filteredOrders = useMemo(() => {
    const term = searchable(orderSearch);
    return orders.filter((order) => {
      const matchesStatus = orderStatusFilter === "all" || order.status === orderStatusFilter;
      const matchesSearch = !term || [
        order.order_number,
        order.customer_name,
        order.customer_email,
        order.customer_phone,
        order.recipient_name,
        order.delivery_city
      ].some((value) => searchable(value).includes(term));
      return matchesStatus && matchesSearch;
    });
  }, [orders, orderSearch, orderStatusFilter]);

  const filteredCustomers = useMemo(() => {
    const term = searchable(customerSearch);
    return customers.filter((customer) => !term || [
      customer.name,
      customer.email,
      customer.phone,
      customer.address
    ].some((value) => searchable(value).includes(term)));
  }, [customers, customerSearch]);

  const filteredProducts = useMemo(() => {
    const term = searchable(productSearch);
    return products.filter((product) => {
      const matchesStatus = productStatusFilter === "all" || product.status === productStatusFilter;
      const matchesSearch = !term || [
        product.title,
        product.brand,
        product.category,
        product.sku,
        ...(product.variants || []).flatMap((variant) => [variant.title, variant.sku])
      ].some((value) => searchable(value).includes(term));
      const matchesInventory = inventoryFilter === "all" || (inventoryFilter === "low" && productHasLowStock(product)) || (inventoryFilter === "out" && product.status === "live" && productTotalStock(product) === 0);
      return matchesStatus && matchesSearch && matchesInventory;
    });
  }, [products, productSearch, productStatusFilter, inventoryFilter]);

  const filteredActivities = useMemo(() => {
    return activities.filter((activity) => {
      if (activityFilter === "active") return isActiveVisitor(activity);
      if (activityFilter === "active-carts") return isActiveCart(activity);
      if (activityFilter === "abandoned-carts") return isAbandonedCart(activity);
      if (activityFilter === "converted") return !!activity.converted_order_number;
      return true;
    });
  }, [activities, activityFilter]);

  const selectedOrder = useMemo(
    () => filteredOrders.find((order) => order.id === selectedOrderId) || filteredOrders[0],
    [orders, filteredOrders, selectedOrderId]
  );

  const selectedCustomer = useMemo(
    () => filteredCustomers.find((customer) => customer.key === selectedCustomerKey) || filteredCustomers[0],
    [customers, filteredCustomers, selectedCustomerKey]
  );

  const selectedProduct = useMemo(
    () => filteredProducts.find((product) => product.id === selectedProductId) || filteredProducts[0],
    [products, filteredProducts, selectedProductId]
  );

  const selectedActivity = useMemo(
    () => filteredActivities.find((activity) => activity.session_id === selectedActivityId) || filteredActivities[0],
    [activities, filteredActivities, selectedActivityId]
  );

  const lowStockProducts = useMemo(() => products.filter(productHasLowStock), [products]);
  const newOrdersCount = orders.filter((order) => order.status === "new").length;
  const unpaidOrdersCount = orders.filter((order) => ["new", "confirmed"].includes(order.status)).length;
  const activeVisitorCount = activities.filter(isActiveVisitor).length;
  const activeCartCount = activities.filter(isActiveCart).length;
  const abandonedCartCount = activities.filter(isAbandonedCart).length;

  function allowLeaveInventory() {
    return !inventoryDirty || window.confirm("Du har ikke gemt lagerændringerne. Fortsæt uden at gemme?");
  }

  function switchTab(tab: AdminTab) {
    if (tab === activeTab) return;
    if (!allowLeaveInventory()) return;
    setActiveTab(tab);
    setInventoryDirty(false);
    setNotice("");
  }

  async function loadAdminData() {
    setIsLoading(true);
    setError("");
    try {
      const [ordersResponse, productsResponse, customersResponse, activityResponse] = await Promise.all([
        fetch("/api/admin/orders"), fetch("/api/admin/products"), fetch("/api/admin/customers"), fetch("/api/admin/activity").catch(() => null)
      ]);
      if (ordersResponse.status === 401) {
        setIsLoggedIn(false);
        setOrders([]); setProducts([]); setCustomerProfiles([]); setActivities([]); setPaymentLinks({});
        return;
      }
      if (!ordersResponse.ok || !productsResponse.ok || !customersResponse.ok) throw new Error("Admin-data kunne ikke hentes. Prøv igen.");
      const ordersData = await ordersResponse.json() as { orders: AdminOrder[] };
      const productsData = await productsResponse.json() as { products: AdminProduct[] };
      const customersData = await customersResponse.json() as { customers: AdminCustomer[] };
      const activityData = activityResponse?.ok ? await activityResponse.json() as { sessions: AdminActivity[] } : { sessions: [] };
      setOrders(ordersData.orders); setProducts(productsData.products); setCustomerProfiles(customersData.customers); setActivities(activityData.sessions);
      setActivityAvailable(!!activityResponse?.ok);
      setLastUpdated(new Date().toISOString());
      setIsLoggedIn(true);
      setInventoryDirty(false);
      setPassword("");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Data kunne ikke hentes.");
    } finally {
      setIsLoading(false);
    }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsLoading(true);
    setError("");

    try {
    const response = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });

    if (!response.ok) {
      setError(response.status === 401 ? "Forkert adgangskode." : "Admin-login mangler konfiguration.");
      setIsLoading(false);
      return;
    }

    await loadAdminData();
    } catch { setError("Kunne ikke logge ind. Prøv igen."); setIsLoading(false); }
  }

  async function logout() {
    await fetch("/api/admin/logout", { method: "POST" });
    setIsLoggedIn(false);
    setOrders([]);
    setProducts([]);
    setCustomerProfiles([]);
    setActivities([]);
    setPassword("");
    setPaymentLinks({});
    setNotice("");
    setInventoryDirty(false);
  }

  async function updateStatus(orderId: string, status: string) {
    if (status === "cancelled" && !window.confirm("Annullér ordren? En eventuel allerede igangværende betaling kan stadig blive gennemført i Stripe.")) return;
    setError(""); setNotice(""); setSavingOrderId(orderId);
    try {
      const response = await fetch("/api/admin/orders", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: orderId, status }) });
      const data = await response.json() as { order?: { status: string }; error?: string };
      if (!response.ok || !data.order) throw new Error(data.error || "Status kunne ikke opdateres.");
      setOrders((current) => current.map((order) => order.id === orderId ? { ...order, status: data.order!.status } : order));
      setNotice("Ordrestatus er gemt.");
    } catch (error) { setError(error instanceof Error ? error.message : "Status kunne ikke opdateres."); }
    finally { setSavingOrderId(""); }
  }

  async function updateCustomer(customer: Customer, update: { name: string; email: string; phone: string; address: string; postcode: string; city: string }) {
    setError("");

    const response = await fetch("/api/admin/customers", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: customer.id,
        key: customer.key,
        originalEmail: customer.email,
        originalPhone: customer.phone,
        originalName: customer.name,
        ...update
      })
    });

    if (!response.ok) {
      setError("Kunden kunne ikke opdateres.");
      return;
    }

    await loadAdminData();
  }

  async function deleteCustomer(customer: Customer) {
    if (!window.confirm("Vil du slette kunden? Ubetalte ordrer slettes helt. Betalte, pakkede og sendte ordrer beholdes, men kundens persondata anonymiseres.")) return;
    setError("");

    const params = new URLSearchParams({
      id: customer.id || "",
      email: customer.email || "",
      phone: customer.phone || "",
      name: customer.name || "",
      orderIds: customer.orders.map((order) => order.id).join(",")
    });
    const response = await fetch(`/api/admin/customers?${params.toString()}`, { method: "DELETE" });
    if (!response.ok) {
      setError("Kunden kunne ikke slettes.");
      return;
    }

    await loadAdminData();
    setSelectedCustomerKey("");
  }

  async function deleteActivity(sessionId: string) {
    if (!window.confirm("Vil du slette denne besøgsaktivitet og kurvsession fra admin?")) return;
    setError("");

    const response = await fetch(`/api/admin/activity?sessionId=${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    if (!response.ok) {
      setError("Besøgsaktiviteten kunne ikke slettes.");
      return;
    }

    setActivities((current) => current.filter((activity) => activity.session_id !== sessionId));
    setSelectedActivityId("");
  }

  async function createPaymentLink(orderId: string) {
    setError(""); setIsCreatingPayment(true);
    try {
      let response = await fetch("/api/admin/stripe-checkout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId }) });
      let data = await response.json() as { url?: string; error?: string; code?:string };
      if (!response.ok && data.code === "unknown_session") {
        const sessionId = window.prompt("Hvis du allerede kender denne ordres Checkout Session-id i Stripe (cs_...), kan du indsætte det her. Ellers vælg Annuller. Der oprettes ikke et nyt betalingslink.");
        if (sessionId?.trim()) {
          response = await fetch("/api/admin/stripe-checkout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId, sessionId:sessionId.trim() }) });
          data = await response.json() as typeof data;
        }
      }
      if (!response.ok || !data.url) throw new Error(data.error || "Betalingslink kunne ikke oprettes.");
      setPaymentLinks((current) => ({ ...current, [orderId]: data.url! }));
    } catch (error) { setError(error instanceof Error ? error.message : "Betalingslink kunne ikke oprettes."); }
    finally { setIsCreatingPayment(false); }
  }

  async function updateProduct(product: AdminProduct, update: InventoryUpdate): Promise<AdminProduct> {
    const response = await fetch("/api/admin/products", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: product.id, expectedUpdatedAt: product.updated_at, ...update }) });
    const data = await response.json() as { product?: AdminProduct; error?: string };
    if (!response.ok || !data.product) throw new Error(data.error || "Produktet kunne ikke gemmes.");
    setProducts((current) => current.map((item) => item.id === product.id ? data.product! : item));
    setNotice("Produktet er gemt.");
    return data.product;
  }

  useEffect(() => {
    void loadAdminData();
  }, []);

  if (!isLoggedIn && !isLoading) {
    return (
      <main className="admin-login-page">
        <form className="admin-login-card" onSubmit={login}>
          <span className="eyebrow">Greenplanet · Admin 2.0</span>
          <h1>Log ind</h1>
          <p>Brug admin-adgangskoden for at se ordrer, kunder og lager.</p>
          <input
            autoFocus
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Admin-adgangskode"
            type="password"
          />
          {error && <div className="admin-error" role="alert">{error}</div>}
      {notice && <div className="admin-notice" role="status">{notice}</div>}
          <button className="btn primary" type="submit">Log ind</button>
        </form>
      </main>
    );
  }

  return (
    <main className="admin-page">
      <header className="admin-header">
        <div>
          <span className="eyebrow">Greenplanet · Admin 2.0</span>
          <h1>{activeTab === "dashboard" ? "Dashboard" : activeTab === "orders" ? "Ordrestyring" : activeTab === "customers" ? "Kundestyring" : activeTab === "inventory" ? "Lagerstyring" : "Besøgsaktivitet"}</h1>
        </div>
        <div className="admin-header-actions">
          <button className="btn" disabled={isLoading} onClick={() => { if (allowLeaveInventory()) void loadAdminData(); }}>Opdater</button>
          <button className="btn" onClick={() => { if (allowLeaveInventory()) void logout(); }}>Log ud</button>
        </div>
      </header>

      {activeTab === "dashboard" && <ConceptTrafficPanel />}
      <nav className="admin-tabs" aria-label="Admin navigation">
        <button className={activeTab === "dashboard" ? "active" : ""} onClick={() => switchTab("dashboard")}>Dashboard</button>
        <button className={activeTab === "orders" ? "active" : ""} onClick={() => switchTab("orders")}>
          Ordrer <span>{orders.length}</span>
        </button>
        <button className={activeTab === "customers" ? "active" : ""} onClick={() => switchTab("customers")}>
          Kunder <span>{customers.length}</span>
        </button>
        <button className={activeTab === "inventory" ? "active" : ""} onClick={() => switchTab("inventory")}>
          Lager <span>{lowStockProducts.length} lav</span>
        </button>
        <button className={activeTab === "activity" ? "active" : ""} onClick={() => switchTab("activity")}>
          Aktivitet <span>{activeCartCount} kurve</span>
        </button>
      </nav>

      <section className="admin-kpi-grid" aria-label="Admin nøgletal">
        <div><span>Nye ordrer</span><strong>{newOrdersCount}</strong></div>
        <div><span>Afventer betaling</span><strong>{unpaidOrdersCount}</strong></div>
        <div><span>Lavt lager</span><strong>{lowStockProducts.length}</strong></div>
        <div><span>Aktive besøgende</span><strong>{activityAvailable ? activeVisitorCount : "—"}</strong></div>
        <div><span>Forladte kurve</span><strong>{activityAvailable ? abandonedCartCount : "—"}</strong></div>
      </section>

      {error && <div className="admin-error" role="alert">{error}</div>}
      {notice && <div className="admin-notice" role="status">{notice}</div>}
      {isLoading && <div className="admin-empty">Henter admin-data...</div>}

      {!isLoading && activeTab === "dashboard" && <AdminDashboard orders={orders} products={products} period={period} setPeriod={setPeriod} lastUpdated={lastUpdated} onOrders={(status, id) => { setOrderSearch(""); setOrderStatusFilter(status); setSelectedOrderId(id || ""); switchTab("orders"); }} onInventory={(filter, id) => { setProductSearch(""); setProductStatusFilter("all"); setInventoryFilter(filter); setSelectedProductId(id || ""); switchTab("inventory"); }} />}

      {!isLoading && activeTab === "orders" && (
        orders.length === 0 ? <div className="admin-empty">Der er ingen ordrer endnu.</div> : (
          <>
            <div className="admin-filter-bar">
              <input value={orderSearch} onChange={(event) => setOrderSearch(event.target.value)} placeholder="Søg ordre, kunde, mail, telefon eller by" />
              <select value={orderStatusFilter} onChange={(event) => setOrderStatusFilter(event.target.value)}>
                <option value="all">Alle statusser</option>
                {statuses.map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
              </select>
            </div>
            {filteredOrders.length === 0 ? <div className="admin-empty">Ingen ordrer matcher filteret.</div> : (
              <section className="admin-grid">
                <div className="admin-orders-list">
                  {filteredOrders.map((order) => (
                    <button
                      className={`admin-order-card ${selectedOrder?.id === order.id ? "active" : ""}`}
                      key={order.id}
                      onClick={() => setSelectedOrderId(order.id)}
                    >
                      <span>{formatDate(order.created_at)}</span>
                      <strong>{order.order_number}</strong>
                      <em>{order.customer_name || "Ukendt kunde"} · {money(order.total)}</em>
                      <b>{statusLabels[order.status] || order.status}</b>
                    </button>
                  ))}
                </div>
                {selectedOrder && <OrderDetail order={selectedOrder} paymentUrl={paymentLinks[selectedOrder.id] || ""} isCreatingPayment={isCreatingPayment} isSavingStatus={!!savingOrderId} onStatus={updateStatus} onPayment={createPaymentLink} />}
              </section>
            )}
          </>
        )
      )}

      {!isLoading && activeTab === "customers" && (
        customers.length === 0 ? <div className="admin-empty">Der er ingen kunder endnu.</div> : (
          <>
            <div className="admin-filter-bar">
              <input value={customerSearch} onChange={(event) => setCustomerSearch(event.target.value)} placeholder="Søg kunde, mail, telefon eller adresse" />
            </div>
            {filteredCustomers.length === 0 ? <div className="admin-empty">Ingen kunder matcher filteret.</div> : (
              <section className="admin-grid">
                <div className="admin-orders-list">
                  {filteredCustomers.map((customer) => (
                    <button
                      className={`admin-order-card ${selectedCustomer?.key === customer.key ? "active" : ""}`}
                      key={customer.key}
                      onClick={() => setSelectedCustomerKey(customer.key)}
                    >
                      <span>{formatDate(customer.latestOrder)}</span>
                      <strong>{customer.name}</strong>
                      <em>{customer.orders.length} ordre · {money(customer.total)}</em>
                      <b>{customer.email || customer.phone || "Ingen kontakt"}</b>
                    </button>
                  ))}
                </div>
                {selectedCustomer && (
                  <CustomerDetail
                    customer={selectedCustomer}
                    onOpenOrder={(orderId) => {
                      setSelectedOrderId(orderId);
                      setOrderStatusFilter("all");
                      setOrderSearch("");
                      switchTab("orders");
                    }}
                    onCustomerUpdate={updateCustomer}
                    onCustomerDelete={deleteCustomer}
                  />
                )}
              </section>
            )}
          </>
        )
      )}

      {!isLoading && activeTab === "inventory" && (
        products.length === 0 ? <div className="admin-empty">Der er ingen produkter i lageret.</div> : (
          <>
            <div className="admin-filter-bar">
              <input value={productSearch} onChange={(event) => { if (allowLeaveInventory()) setProductSearch(event.target.value); }} placeholder="Søg produkt, brand, SKU eller variant" />
              <select value={productStatusFilter} onChange={(event) => { if (allowLeaveInventory()) setProductStatusFilter(event.target.value); }}>
                <option value="all">Alle produktstatusser</option>
                {productStatuses.map((status) => <option key={status} value={status}>{productStatusLabels[status]}</option>)}
              </select>
              <select aria-label="Lagerfilter" value={inventoryFilter} onChange={(event) => { if (allowLeaveInventory()) setInventoryFilter(event.target.value); }}>
                <option value="all">Alle lagerniveauer</option><option value="low">Lavt lager</option><option value="out">Udsolgte produkter</option>
              </select>
            </div>
            {filteredProducts.length === 0 ? <div className="admin-empty">Ingen produkter matcher filteret.</div> : (
              <section className="admin-grid">
                <div className="admin-orders-list">
                  {filteredProducts.map((product) => (
                    <button
                      className={`admin-order-card ${selectedProduct?.id === product.id ? "active" : ""}`}
                      key={product.id}
                      onClick={() => { if (selectedProduct?.id === product.id || allowLeaveInventory()) setSelectedProductId(product.id); }}
                    >
                      <span>{product.brand} · {product.category}</span>
                      <strong>{product.title}</strong>
                      <em>{product.sku || "Ingen SKU"} · {money(product.price)}</em>
                      <b>{productHasLowStock(product) ? `${productTotalStock(product)} på lager` : `${productTotalStock(product)} stk.`}</b>
                    </button>
                  ))}
                </div>
                {selectedProduct && (
                  <InventoryDetail
                    key={selectedProduct.id}
                    product={selectedProduct}
                    onProductUpdate={updateProduct}
                    onDirtyChange={setInventoryDirty}
                  />
                )}
              </section>
            )}
          </>
        )
      )}

      {!isLoading && activeTab === "activity" && (
        !activityAvailable ? <div className="admin-error">Besøgsaktivitet kunne ikke hentes. Prøv at opdatere.</div> : activities.length === 0 ? <div className="admin-empty">Der er ingen besøgsaktivitet endnu.</div> : (
          <>
            <div className="admin-filter-bar">
              <select value={activityFilter} onChange={(event) => setActivityFilter(event.target.value)}>
                <option value="all">Alle besøg</option>
                <option value="active">Aktive besøgende</option>
                <option value="active-carts">Aktive kurve</option>
                <option value="abandoned-carts">Forladte kurve</option>
                <option value="converted">Konverterede</option>
              </select>
            </div>
            {filteredActivities.length === 0 ? <div className="admin-empty">Ingen sessioner matcher filteret.</div> : (
              <section className="admin-grid">
                <div className="admin-orders-list">
                  {filteredActivities.map((activity) => (
                    <button
                      className={`admin-order-card ${selectedActivity?.session_id === activity.session_id ? "active" : ""}`}
                      key={activity.session_id}
                      onClick={() => setSelectedActivityId(activity.session_id)}
                    >
                      <span>{relativeActivity(activity.last_seen_at)} · {activity.current_view || "ukendt side"}</span>
                      <strong>{hasCart(activity) ? `${activity.cart_gift_count} gave${activity.cart_gift_count === 1 ? "" : "r"} i kurv` : "Besøgende uden kurv"}</strong>
                      <em>{hasCart(activity) ? money(activity.cart_total) : `${activity.page_views} sidevisninger`}</em>
                      <b>{activity.converted_order_number ? "Blev til ordre" : isAbandonedCart(activity) ? "Forladt kurv" : isActiveCart(activity) ? "Aktiv kurv" : isActiveVisitor(activity) ? "Aktiv" : "Inaktiv"}</b>
                    </button>
                  ))}
                </div>
                {selectedActivity && <ActivityDetail activity={selectedActivity} onDelete={deleteActivity} />}
              </section>
            )}
          </>
        )
      )}
    </main>
  );
}

function ActivityDetail({ activity, onDelete }: { activity: AdminActivity; onDelete: (sessionId: string) => void }) {
  const status = activity.converted_order_number
    ? "Blev til ordre"
    : isAbandonedCart(activity)
      ? "Forladt kurv"
      : isActiveCart(activity)
        ? "Aktiv kurv"
        : isActiveVisitor(activity)
          ? "Aktiv besøgende"
          : "Inaktiv";
  const contact = [activity.customer_email, activity.customer_phone].filter(Boolean).join(" · ");

  return (
    <article className="admin-detail panel">
      <div className="admin-detail-head">
        <div>
          <span className="eyebrow">Besøg</span>
          <h2>{status}</h2>
          <p>Sidst aktiv: {relativeActivity(activity.last_seen_at)}</p>
        </div>
        <div className="activity-status-pill">{status}</div>
      </div>
      <div className="admin-danger-row">
        <button className="btn danger" onClick={() => onDelete(activity.session_id)}>
          {hasCart(activity) && !activity.converted_order_number ? "Slet kurvsession" : "Slet aktivitet"}
        </button>
      </div>

      <div className="admin-summary-row">
        <div><span>Gaver i kurv</span><strong>{activity.cart_gift_count}</strong></div>
        <div><span>Produkter</span><strong>{activity.cart_item_count}</strong></div>
        <div><span>Kurvsum</span><strong>{money(activity.cart_total)}</strong></div>
      </div>

      <div className="admin-info-grid">
        <section>
          <h3>Session</h3>
          <p>Første besøg: {formatDate(activity.first_seen_at)}</p>
          <p>Seneste aktivitet: {formatDate(activity.last_seen_at)}</p>
          <p>Sidevisninger: {activity.page_views}</p>
          <p>Nuværende side: {activity.current_view || "Ukendt"}</p>
        </section>
        <section>
          <h3>Kontakt i checkout</h3>
          <p><strong>{activity.customer_name || "Anonym besøgende"}</strong></p>
          <p>{contact || "Ingen kontaktoplysninger tastet"}</p>
          {activity.converted_order_number && <p>Ordre: {activity.converted_order_number}</p>}
        </section>
      </div>

      <div className="admin-note">
        <span>Side</span>
        <p>{activity.current_path || "Ingen side registreret"}</p>
      </div>

      <h3 className="admin-section-title">Kurvindhold</h3>
      <div className="admin-lines">
        {activity.cart_items?.length ? activity.cart_items.map((item, index) => (
          <div className="admin-line" key={`${activity.session_id}-${index}`}>
            <div>
              <strong>{item.title || "Kurvlinje"}</strong>
              <span>{item.source || "Ukendt type"}</span>
            </div>
            <em>{money(item.total || 0)}</em>
            {!!item.products?.length && (
              <ul>
                {item.products.map((product) => <li key={product}>{product}</li>)}
              </ul>
            )}
          </div>
        )) : <div className="admin-empty">Der er ingen varer i kurven.</div>}
      </div>

      <div className="checkout-note">
        <strong>Forladt kurv</strong>
        <span>Dette er en besøgs- og kurvsession, ikke nødvendigvis en oprettet kunde. Kontakt kun personer om en forladt kurv, hvis der er et lovligt grundlag og passende samtykke.</span>
      </div>
    </article>
  );
}

function OrderDetail({
  order,
  paymentUrl,
  isCreatingPayment,
  onStatus,
  onPayment,
  isSavingStatus
}: {
  order: AdminOrder;
  paymentUrl: string;
  isCreatingPayment: boolean;
  onStatus: (orderId: string, status: string) => void;
  onPayment: (orderId: string) => void;
  isSavingStatus: boolean;
}) {
  return (
    <article className="admin-detail panel">
      <div className="admin-detail-head">
        <div>
          <span className="eyebrow">Ordre</span>
          <h2>{order.order_number}</h2>
          <p>{formatDate(order.created_at)}</p>
        </div>
        <select aria-label="Ordrestatus" value={order.status} disabled={isSavingStatus || !availableOrderTransitions(order.status).length} onChange={(event) => onStatus(order.id, event.target.value)}>
          {[order.status, ...availableOrderTransitions(order.status)].map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
        </select>
      </div>
      <p className="admin-muted">Betalingsstatus: {isPaidOrder(order.status) ? "Betalt (registreret)" : order.status === "cancelled" ? "Annulleret" : "Afventer Stripe"}. Ordrehistorik bevares.</p>

      <div className="admin-summary-row">
        <div><span>Total</span><strong>{money(order.total)}</strong></div>
        <div><span>Linjer</span><strong>{order.order_lines.length}</strong></div>
        <div><span>Status</span><strong>{statusLabels[order.status] || order.status}</strong></div>
      </div>

      {canCreatePaymentLink(order.status) && <div className="admin-payment-box">
        <div>
          <span>Stripe</span>
          <strong>Betalingslink</strong>
          <p>Opret et Stripe Checkout-link, når fragt og ordre er godkendt.</p>
        </div>
        <button className="btn primary" disabled={isCreatingPayment} onClick={() => onPayment(order.id)}>
          {isCreatingPayment ? "Opretter..." : "Opret betalingslink"}
        </button>
        {paymentUrl && (
          <div className="admin-payment-url">
            <input readOnly value={paymentUrl} onFocus={(event) => event.target.select()} />
            <a className="btn" href={paymentUrl} rel="noreferrer" target="_blank">Åbn</a>
          </div>
        )}
      </div>}

      <div className="admin-info-grid">
        <section>
          <h3>Bestiller</h3>
          <p><strong>{order.customer_name || "Ikke udfyldt"}</strong></p>
          <p>{orderContact(order)}</p>
          <p>{orderAddress(order.customer_address, order.customer_postcode, order.customer_city)}</p>
        </section>
        <section>
          <h3>Levering</h3>
          <p><strong>{order.delivery_method || "Ikke valgt"}</strong></p>
          <p>{order.recipient_name || "Ingen modtager"}</p>
          <p>{orderAddress(order.delivery_address, order.delivery_postcode, order.delivery_city)}</p>
          <p>{order.requested_delivery_date ? `Ønsket dato: ${order.requested_delivery_date}` : "Ingen ønsket dato"}</p>
        </section>
      </div>

      {order.delivery_note && (
        <div className="admin-note">
          <span>Leveringsnote</span>
          <p>{order.delivery_note}</p>
        </div>
      )}

      <h3 className="admin-section-title">Ordrelinjer</h3>
      <div className="admin-lines">
        {order.order_lines.map((line) => (
          <div className="admin-line" key={line.id}>
            <div>
              <strong>{line.title}</strong>
              <span>{line.note}</span>
            </div>
            <em>{money(line.total)}</em>
            {line.card_text && <p><b>Korttekst:</b> {line.card_text}</p>}
            {!!line.items?.length && (
              <ul>
                {line.items.map((item, index) => (
                  <li key={`${line.id}-${index}`}>
                    {item.title}{item.selectedVariant?.title ? ` · ${item.selectedVariant.title}` : ""}{item.brand ? ` · ${item.brand}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </article>
  );
}

function CustomerDetail({
  customer,
  onOpenOrder,
  onCustomerUpdate,
  onCustomerDelete
}: {
  customer: Customer;
  onOpenOrder: (orderId: string) => void;
  onCustomerUpdate: (customer: Customer, update: { name: string; email: string; phone: string; address: string; postcode: string; city: string }) => void;
  onCustomerDelete: (customer: Customer) => void;
}) {
  const [form, setForm] = useState({
    name: customer.name === "Ukendt kunde" ? "" : customer.name,
    email: customer.email || "",
    phone: customer.phone || "",
    address: customer.address && customer.address !== "Ingen adresse" ? customer.address.split(", ")[0] || "" : "",
    postcode: customer.postcode || "",
    city: customer.city || ""
  });

  useEffect(() => {
    setForm({
      name: customer.name === "Ukendt kunde" ? "" : customer.name,
      email: customer.email || "",
      phone: customer.phone || "",
      address: customer.address && customer.address !== "Ingen adresse" ? customer.address.split(", ")[0] || "" : "",
      postcode: customer.postcode || "",
      city: customer.city || ""
    });
  }, [customer.key, customer.name, customer.email, customer.phone, customer.address, customer.postcode, customer.city]);

  return (
    <article className="admin-detail panel">
      <div className="admin-detail-head">
        <div>
          <span className="eyebrow">Kunde</span>
          <h2>{customer.name}</h2>
          <p>{customer.email || customer.phone || "Ingen kontaktoplysninger"}</p>
        </div>
      </div>

      <div className="admin-summary-row">
        <div><span>Ordrer</span><strong>{customer.orders.length}</strong></div>
        <div><span>Betalte ordrer</span><strong>{money(customer.total)}</strong></div>
        <div><span>Seneste</span><strong>{formatDate(customer.latestOrder)}</strong></div>
      </div>

      <div className="admin-info-grid">
        <section>
          <h3>Kontakt</h3>
          <p>{customer.email || "Ingen e-mail"}</p>
          <p>{customer.phone || "Intet telefonnummer"}</p>
        </section>
        <section>
          <h3>Adresse</h3>
          <p>{customer.address || "Ingen adresse"}</p>
        </section>
      </div>

      <h3 className="admin-section-title">Rediger kunde</h3>
      <div className="admin-customer-form">
        <input value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="Navn" />
        <input value={form.email} onChange={(event) => setForm((current) => ({ ...current, email: event.target.value }))} placeholder="E-mail" />
        <input value={form.phone} onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))} placeholder="Telefon" />
        <input value={form.address} onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))} placeholder="Adresse" />
        <input value={form.postcode} onChange={(event) => setForm((current) => ({ ...current, postcode: event.target.value }))} placeholder="Postnr." />
        <input value={form.city} onChange={(event) => setForm((current) => ({ ...current, city: event.target.value }))} placeholder="By" />
        <button className="btn primary" onClick={() => onCustomerUpdate(customer, form)}>Gem kunde</button>
        <button className="btn danger" onClick={() => onCustomerDelete(customer)}>Slet kunde</button>
      </div>

      <h3 className="admin-section-title">Kundens ordrer</h3>
      <div className="admin-lines">
        {customer.orders.map((order) => (
          <button className="admin-line admin-line-button" key={order.id} onClick={() => onOpenOrder(order.id)}>
            <div>
              <strong>{order.order_number}</strong>
              <span>{formatDate(order.created_at)} · {statusLabels[order.status] || order.status}</span>
            </div>
            <em>{money(order.total)}</em>
          </button>
        ))}
      </div>
    </article>
  );
}

type InventoryUpdate = { stock?: number; price?: number; cost?: number; status?: string; variantUpdates?: { id: string; stock?: number; price?: number }[] };

function AdminDashboard({ orders, products, period, setPeriod, lastUpdated, onOrders, onInventory }: {
  orders: AdminOrder[]; products: AdminProduct[]; period: number; setPeriod: (days: number) => void; lastUpdated: string;
  onOrders: (status: string, id?: string) => void; onInventory: (filter: string, id?: string) => void;
}) {
  const metrics = getOrderMetrics(orders, period);
  const low = products.filter(productHasLowStock);
  const packing = orders.filter((order) => order.status === "paid");
  const pending = orders.filter((order) => order.status === "new");
  const packed = orders.filter((order) => order.status === "packed");
  const latest = orders.slice(0, 5);
  return <div className="admin-dashboard">
    <section className="admin-overview">
      <div><span className="eyebrow">Forretningsoverblik</span><h2>Dit overblik i dag</h2><p>Følg salg, ordrer og lager. {lastUpdated && `Senest opdateret ${formatDate(lastUpdated)}.`}</p></div>
      <label>Periode<select value={period} onChange={(event) => setPeriod(Number(event.target.value))}><option value={7}>Seneste 7 døgn</option><option value={30}>Seneste 30 døgn</option><option value={90}>Seneste 90 døgn</option><option value={0}>Alle registrerede ordrer</option></select></label>
    </section>
    <div className="admin-sales-grid">
      <div><span>Betalte ordrer · beløb inkl. fragt</span><strong>{money(metrics.revenue)}</strong></div>
      <div><span>Registrerede ordrer</span><strong>{metrics.orderCount}</strong></div>
      <div><span>Betalte ordrer</span><strong>{metrics.paidCount}</strong></div>
      <div><span>Gennemsnitlig betalt ordre</span><strong>{money(metrics.average)}</strong></div>
    </div>
    <p className="admin-muted">Beløb er baseret på ordredato og registreret status (betalt, pakket eller sendt), ikke en afstemning mod Stripe eller bogføring.</p>
    <section className="admin-dashboard-panel"><h3>Dagens opgaver</h3><div className="admin-task-grid">
      <button onClick={() => onOrders("new")}><strong>{pending.length}</strong><span>Nye ordrer</span><small>Gennemse ordrer →</small></button>
      <button onClick={() => onOrders("paid")}><strong>{packing.length}</strong><span>Klar til pakning</span><small>Pak ordrer →</small></button>
      <button onClick={() => onOrders("packed")}><strong>{packed.length}</strong><span>Klar til afsendelse</span><small>Send ordrer →</small></button>
      <button onClick={() => onInventory("low")}><strong>{low.length}</strong><span>Produkter med lavt lager</span><small>Se lager →</small></button>
    </div></section>
    <div className="admin-dashboard-split">
      <section className="admin-dashboard-panel"><h3>Seneste ordrer</h3>{latest.length ? latest.map((order) => <button className="admin-dash-row" key={order.id} onClick={() => onOrders(order.status, order.id)}><span><strong>{order.order_number}</strong><small>{formatDate(order.created_at)} · {statusLabels[order.status]}</small></span><b>{money(order.total)}</b></button>) : <p>Ingen ordrer endnu.</p>}</section>
      <section className="admin-dashboard-panel"><h3>Lageradvarsler</h3>{low.length ? low.slice(0, 6).map((product) => <button className="admin-dash-row" key={product.id} onClick={() => onInventory("low", product.id)}><span><strong>{product.title}</strong><small>{product.sku || product.category}</small></span><b>{productTotalStock(product)} stk.</b></button>) : <p>Ingen produkter med lavt lager.</p>}</section>
    </div>
  </div>;
}

function inventoryDraft(product: AdminProduct) {
  return { stock: String(product.stock), price: String(product.price), cost: String(product.cost), status: product.status,
    variants: (product.variants || []).map((variant) => ({ id: variant.id, stock: String(variant.stock), price: String(variant.price) })) };
}

function InventoryDetail({ product, onProductUpdate, onDirtyChange }: {
  product: AdminProduct; onProductUpdate: (product: AdminProduct, update: InventoryUpdate) => Promise<AdminProduct>; onDirtyChange: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState(() => inventoryDraft(product));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [formError, setFormError] = useState("");
  const original = inventoryDraft(product);
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  function edit(field: "stock" | "price" | "cost" | "status", value: string) { setDraft((current) => ({ ...current, [field]: value })); setFeedback(""); setFormError(""); }
  function editVariant(id: string, field: "stock" | "price", value: string) { setDraft((current) => ({ ...current, variants: current.variants.map((v) => v.id === id ? { ...v, [field]: value } : v) })); setFeedback(""); setFormError(""); }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setFormError(""); setFeedback("");
    if (!dirty || saving) return;
    const update: InventoryUpdate = {};
    for (const field of ["stock", "price", "cost"] as const) {
      if (draft[field] === original[field] || (field === "stock" && draft.variants.length)) continue;
      const number = parseInventoryNumber(draft[field], field === "stock");
      if (number === null) { setFormError("Udfyld lager som et helt tal og priser med højst to decimaler."); return; }
      update[field] = number;
    }
    if (draft.status !== original.status) update.status = draft.status;
    const changes: NonNullable<InventoryUpdate["variantUpdates"]> = [];
    for (const item of draft.variants) {
      const prior = original.variants.find((variant) => variant.id === item.id)!;
      const change: { id: string; stock?: number; price?: number } = { id: item.id };
      for (const field of ["stock", "price"] as const) {
        if (item[field] === prior[field]) continue;
        const number = parseInventoryNumber(item[field], field === "stock");
        if (number === null) { setFormError("Kontrollér variantlager og variantpriser."); return; }
        change[field] = number;
      }
      if (Object.keys(change).length > 1) changes.push(change);
    }
    if (changes.length) update.variantUpdates = changes;
    if (!Object.keys(update).length) return;
    setSaving(true);
    try { const saved = await onProductUpdate(product, update); setDraft(inventoryDraft(saved)); setFeedback("Ændringer gemt."); }
    catch (error) { setFormError(error instanceof Error ? error.message : "Ændringer kunne ikke gemmes."); }
    finally { setSaving(false); }
  }
  const variants = product.variants || [];
  const lowVariantCount = variants.filter((variant) => variant.status !== "archived" && variant.stock <= 2).length;
  return <article className="admin-detail panel">
    <div className="admin-detail-head"><div><span className="eyebrow">Lager</span><h2>{product.title}</h2><p>{product.brand} · {product.category}</p></div><span className="activity-status-pill">{productStatusLabels[product.status]}</span></div>
    <div className="admin-summary-row"><div><span>Samlet lager</span><strong>{productTotalStock(product)}</strong></div><div><span>Salgspris</span><strong>{money(product.price)}</strong></div><div><span>Kostpris</span><strong>{money(product.cost)}</strong></div></div>
    <form onSubmit={save}>
      <fieldset className="admin-edit-fields" disabled={saving}>
        <legend>Redigér produkt</legend>
        <label>Produktstatus<select value={draft.status} onChange={(event) => edit("status", event.target.value)}>{productStatuses.map((status) => <option key={status} value={status}>{productStatusLabels[status]}</option>)}</select></label>
        {!variants.length ? <div><span>Antal på lager</span><div className="admin-inventory-controls"><button className="btn" type="button" onClick={() => edit("stock", String(Math.max(0, (Number(draft.stock) || 0) - 1)))} aria-label="Fjern én vare">−1</button><input aria-label="Antal på lager" inputMode="numeric" value={draft.stock} onChange={(event) => edit("stock", event.target.value)} /><button className="btn" type="button" onClick={() => edit("stock", String((Number(draft.stock) || 0) + 1))} aria-label="Tilføj én vare">+1</button></div></div> : <p className="admin-muted">Samlet lager beregnes ud fra variantlageret.</p>}
        <div className="admin-price-controls"><label><span>Salgspris (kr.)</span><input inputMode="decimal" value={draft.price} onChange={(event) => edit("price", event.target.value)} /></label><label><span>Kostpris (kr.)</span><input inputMode="decimal" value={draft.cost} onChange={(event) => edit("cost", event.target.value)} /></label></div>
        {!!variants.length && <div className="admin-variant-list"><strong>Variantlager og priser</strong>{draft.variants.map((item) => {
          const variant = variants.find((v) => v.id === item.id)!;
          return <div className="admin-variant-row" key={item.id}><div><span>{variant.title}</span><em>{variant.sku || "Ingen SKU"}</em></div><button className="btn" type="button" aria-label={`Fjern én ${variant.title}`} onClick={() => editVariant(item.id, "stock", String(Math.max(0, (Number(item.stock) || 0) - 1)))}>−1</button><input aria-label={`Lager ${variant.title}`} inputMode="numeric" value={item.stock} onChange={(event) => editVariant(item.id, "stock", event.target.value)} /><button className="btn" type="button" aria-label={`Tilføj én ${variant.title}`} onClick={() => editVariant(item.id, "stock", String((Number(item.stock) || 0) + 1))}>+1</button><label className="admin-variant-price"><span>Variantpris</span><input aria-label={`Pris ${variant.title}`} inputMode="decimal" value={item.price} onChange={(event) => editVariant(item.id, "price", event.target.value)} /></label></div>;
        })}</div>}
      </fieldset>
      {formError && <p role="alert" className="admin-error">{formError}</p>}{feedback && <p role="status" className="admin-notice">{feedback}</p>}
      <div className="admin-save-bar"><span>{dirty ? "Ikke gemte ændringer" : "Ingen ændringer"}</span><button type="button" className="btn" disabled={!dirty || saving} onClick={() => { setDraft(inventoryDraft(product)); setFormError(""); setFeedback(""); }}>Fortryd</button><button type="submit" className="btn primary" disabled={!dirty || saving}>{saving ? "Gemmer…" : "Gem ændringer"}</button></div>
    </form>
    <div className="admin-info-grid"><section><h3>Produktdata</h3><p>SKU: {product.sku || "Ingen SKU"}</p><p>Gaveæske-egnet: {product.giftbox_eligible ? "Ja" : "Nej"}</p></section><section><h3>Lageralarm</h3><p>{productHasLowStock(product) ? `Lav lagerbeholdning${lowVariantCount ? ` på ${lowVariantCount} variant(er)` : ""}. Overvej genbestilling.` : "Lagerbeholdningen ser fin ud."}</p></section></div>
  </article>;
}
