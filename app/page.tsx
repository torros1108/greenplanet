"use client";

import { HootAiPanel } from "@/components/hoot-ai-panel"
import type { FormEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { hasAnalyticsConsent, openCookieSettings } from "./AnalyticsConsent";
import { GiftboxCard } from "./_components/GiftboxCard";
import { analyticsItem, ecommercePayload, type AnalyticsItem } from "@/lib/analytics";
import { giftboxes as initialGiftboxes, initialProducts, productSpecs, type Giftbox, type Product, type ProductVariant } from "@/lib/data";
import { polishDanishProductCopy } from "@/lib/publicCopy";
import { canAddProduct, isProductAvailable, publicVariants } from "@/lib/catalogRules";
import { money } from "@/lib/money";
import { alreadyInCartLabel, exceedsCartStock } from "@/lib/cartStock";

const boxPrice = 49;
const cardPrice = 0;
const deliveryShippingPrice = 49;
const cartStorageKey = "greenplanet-cart";
const orderStorageKey = "greenplanet-orders";
const visitorSessionStorageKey = "greenplanet-visitor-session";
const companyInfo = {
  name: "Greenplanet",
  cvr: "44640376",
  address: "Bøgevejen 6",
  postcode: "2850",
  city: "Nærum",
  email: "hello@greenplanet.dk"
};
const publicViews = ["home", "giftboxes", "products", "builder", "orders", "confirmation", "contact", "delivery", "returns", "legal", "terms", "privacy", "cookies"] as const;

type PolicyView = "contact" | "delivery" | "returns" | "legal" | "terms" | "privacy" | "cookies";
type View = "home" | "giftboxes" | "products" | "builder" | "import" | "orders" | "product" | "confirmation" | PolicyView;
type CartItem = Product & { selectedVariant?: ProductVariant };
type CartLine = {
  id: string;
  title: string;
  note: string;
  cardText: string;
  items: CartItem[];
  total: number;
  source?: {
    type: "giftbox" | "custom" | "product";
    giftboxId?: string;
    selectedIds?: string[];
    selectedVariants?: Record<string, string>;
  };
};
type ProductCardItem = {
  key: string;
  product: Product;
  variant?: ProductVariant;
  title: string;
  description: string;
  price: number;
  meta: string;
};

type SavedOrder = {
  id: string;
  createdAt: string;
  lines: CartLine[];
  total: number;
  customer: {
    name: string;
    email: string;
    phone: string;
    address: string;
    postcode: string;
    city: string;
    createProfile?: boolean;
  };
  delivery: {
    method: string;
    recipientName: string;
    address: string;
    postcode: string;
    city: string;
    requestedDate: string;
    note: string;
  };
};
type TrackingCartItem = {
  title: string;
  total: number;
  products: string[];
  source: string;
};

type PolicyPage = { eyebrow: string; title: string; intro: string; sections: { title: string; body: string }[] };
type SupabaseProductRow = {
  legacy_id: string | null;
  slug: string;
  title: string;
  brand: string;
  category: string;
  description: string;
  cost: number | string;
  price: number | string;
  stock: number;
  sku: string | null;
  variants?: ProductVariant[] | null;
  image_url: string | null;
  images?: string[] | null;
  giftbox_eligible: boolean;
  occasions: string[] | null;
  shape: Product["shape"];
  status: string;
  specs?: { label: string; value: string }[] | null;
};
type SupabaseGiftboxRow = {
  legacy_id: string | null;
  slug: string;
  title: string;
  category: string;
  description: string;
  note: string | null;
  recipient: string | null;
  occasion: string | null;
  packing: string | null;
  card_text: string | null;
  delivery: string | null;
  why: string | null;
  details: string[] | null;
};
type SupabaseGiftboxLinkRow = {
  sort_order: number;
  giftboxes: { legacy_id: string | null } | null;
  products: { legacy_id: string | null } | null;
};
type SupabasePageRow = {
  slug: PolicyView;
  title: string;
  eyebrow: string | null;
  intro: string | null;
  sections: { title: string; body: string }[] | null;
};

function sendEcommerceEvent(name: "view_item" | "add_to_cart" | "remove_from_cart" | "begin_checkout" | "purchase", payload: ReturnType<typeof ecommercePayload>) {
  if (!hasAnalyticsConsent() || typeof window === "undefined" || !window.gtag || window["ga-disable-G-53L8K46EHN"]) return false;
  window.gtag("event", name, payload);
  return true;
}

function cartAnalyticsItems(lines: CartLine[]): AnalyticsItem[] {
  return lines.flatMap((line) => line.items.map((item) => analyticsItem({ id: item.id, title: item.title, brand: item.brand, price: item.price, variant: item.selectedVariant?.title })));
}

async function trackVerifiedPurchase(orderNumber: string) {
  if (!hasAnalyticsConsent()) return;
  const storageKey = `greenplanet-ga4-purchase-${orderNumber}`;
  if (window.localStorage.getItem(storageKey)) return;
  const response = await fetch(`/api/orders/paid?order=${encodeURIComponent(orderNumber)}`, { headers: { Accept: "application/json" } });
  if (!response.ok) return;
  const data = await response.json() as { paid?: boolean; event?: ReturnType<typeof ecommercePayload> };
  if (!data.paid || !data.event) return;
  if (sendEcommerceEvent("purchase", data.event)) window.localStorage.setItem(storageKey, "sent");
}

function moveSeries(title: string) {
  return title
    .replace(/\s+(kompressionsleggings|løbeleggings|leggings|sports-bh|løbetop)$/i, "")
    .trim()
    .toLowerCase();
}

function moveProductType(title: string) {
  const value = title.toLowerCase();
  if (/legging/.test(value)) return "Leggings";
  if (/sports-bh|løbetop|\btop\b/.test(value)) return "Toppe & sports-bh’er";
  if (/hoodie|cardigan|jacket/.test(value)) return "Hoodies & cardigans";
  return "Andet";
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function margin(product: Product) {
  return product.price ? Math.round(((product.price - product.cost) / product.price) * 100) : 0;
}

function inferCategory(brand: string, title: string) {
  const text = `${brand} ${title}`.toLowerCase();
  if (/baby|rabbit|towel|babynest|sleeper|sokind|belly/.test(text)) return "Baby & barsel";
  if (/klei|olie|rozenwater|ghassoul|argan|hennep|bentoniet/.test(text)) return "Naturlig beauty";
  if (/legging|bra|bh|jacket|jakke|sweat|shorts|athletics/.test(text)) return "Move";
  return "Livsstil";
}

function parsePrice(value: unknown) {
  if (typeof value === "number") return value;
  const normalized = String(value ?? "")
    .replace(/[^\d,.-]/g, "")
    .replace(/\./g, "")
    .replace(",", ".");
  return Number.parseFloat(normalized) || 0;
}

function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (char === '"' && quoted && next === '"') {
      value += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(value.trim());
      value = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(value.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      value = "";
    } else {
      value += char;
    }
  }

  row.push(value.trim());
  if (row.some((cell) => cell !== "")) rows.push(row);
  if (rows.length < 2) return [];

  const headers = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(headers.map((header, index) => [header, cells[index] || ""])));
}



function fromSupabaseProduct(row: SupabaseProductRow): Product {
  return {
    id: row.legacy_id || row.slug,
    title: row.title,
    brand: row.brand,
    category: row.category,
    tags: [],
    description: polishDanishProductCopy(row.description),
    specs: Array.isArray(row.specs)
      ? row.specs
          .map((spec) => ({
            label: polishDanishProductCopy(String(spec.label || "")),
            value: polishDanishProductCopy(String(spec.value || ""))
          }))
          .filter((spec) => spec.label && spec.value)
      : undefined,
    cost: 0,
    price: Number(row.price) || 0,
    stock: row.stock || 0,
    sku: row.sku || "",
    variants: Array.isArray(row.variants)
      ? row.variants
          .map((variant) => ({
            id: String(variant.id || variant.sku || variant.title),
            title: String(variant.title || variant.sku || "Variant"),
            sku: String(variant.sku || ""),
            price: Number(variant.price) || Number(row.price) || 0,
            stock: Number(variant.stock) || 0,
            image: String(variant.image || ""),
            status: variant.status || "live"
          }))
      : [],
    image: row.image_url || "",
    images: Array.isArray(row.images) ? row.images.filter(Boolean) : undefined,
    giftbox: row.giftbox_eligible,
    occasions: row.occasions || [],
    shape: row.shape || "box",
    status: row.status === "live" ? "Live" : "Kladde"
  };
}

function ProductShape({ shape }: { shape: Product["shape"] }) {
  return <span className={`shape ${shape === "bottle" ? "" : shape}`} />;
}

function variantColor(variant?: ProductVariant | null) {
  if (!variant) return null;
  const title = variant.title.toLowerCase();
  if (title.includes("beige")) return "#d8c4a6";
  if (title.includes("sea blue")) return "#8fb8c9";
  if (title.includes("forest green")) return "#2f5a3d";
  return "#dfeade";
}

function ProductVisual({ product, variant }: { product: Product; variant?: ProductVariant | null }) {
  const color = variantColor(variant);
  const image = variant?.image || product.image;

  return (
    <div
      className={`visual-frame ${color ? "has-variant" : ""}`}
      style={color ? { ["--variant-color" as string]: color } : undefined}
    >
      {variant && (
        <div className="variant-badge">
          <span className="variant-swatch" />
          {variant.title}
        </div>
      )}
      {image ? (
      <img
        className="product-image"
        src={image}
        alt={variant ? `${product.title} - ${variant.title}` : product.title}
        loading="lazy"
        onError={(event) => {
          event.currentTarget.style.display = "none";
        }}
      />
      ) : (
        <ProductShape shape={product.shape} />
      )}
    </div>
  );
}

function productGalleryImages(product: Product, variant?: ProductVariant | null) {
  const images = [variant?.image, product.image, ...(product.images || []), ...publicVariants(product.variants).map((item) => item.image)]
    .filter(Boolean) as string[];
  return Array.from(new Set(images));
}

function ProductGallery({ product, variant }: { product: Product; variant?: ProductVariant | null }) {
  const images = productGalleryImages(product, variant);
  const [activeImage, setActiveImage] = useState(images[0] || "");

  useEffect(() => {
    setActiveImage(images[0] || "");
  }, [images[0], variant?.id, product.id]);

  if (!images.length) return <ProductVisual product={product} variant={variant} />;

  return (
    <div className="product-gallery">
      <div className="gallery-main visual-frame">
        <img
          className="product-image"
          src={activeImage}
          alt={product.title}
          loading="lazy"
          onError={(event) => {
            event.currentTarget.style.display = "none";
          }}
        />
      </div>
      {images.length > 1 && (
        <div className="gallery-thumbs" aria-label="Produktbilleder">
          {images.map((image, index) => (
            <button
              className={`gallery-thumb ${image === activeImage ? "active" : ""}`}
              key={image}
              onClick={() => setActiveImage(image)}
              type="button"
              aria-label={`Vis produktbillede ${index + 1}`}
            >
              <img src={image} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function GreenplanetLogo({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`logo-lockup ${compact ? "compact" : ""}`} aria-label="Greenplanet">
      <img
        className="brand-logo"
        src={compact ? "/brand/greenplanet-logo-black-crop.png" : "/brand/greenplanet-logo-white-crop.png"}
        alt="Greenplanet"
      />
    </div>
  );
}

export default function Home() {
  const [view, setView] = useState<View>("home");
  const skipInitialHashSync = useRef(true);
  const [visitorSessionId, setVisitorSessionId] = useState("");
  const [products, setProducts] = useState<Product[]>(initialProducts);
  const [giftboxCatalog, setGiftboxCatalog] = useState<Giftbox[]>(initialGiftboxes);
  const [policyCatalog, setPolicyCatalog] = useState<Record<PolicyView, PolicyPage>>(defaultPolicyPages);
  const [selected, setSelected] = useState<string[]>(["p3", "p4", "p6"]);
  const [category, setCategory] = useState("Alle");
  const [moveFilter, setMoveFilter] = useState("Alle");
  const [occasion, setOccasion] = useState("Alle");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [cartRestored, setCartRestored] = useState(false);
  const [csvText, setCsvText] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [customerPostcode, setCustomerPostcode] = useState("");
  const [customerCity, setCustomerCity] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [recipientAddress, setRecipientAddress] = useState("");
  const [recipientPostcode, setRecipientPostcode] = useState("");
  const [recipientCity, setRecipientCity] = useState("");
  const [deliveryDate, setDeliveryDate] = useState("");
  const [deliveryMethod, setDeliveryMethod] = useState("Send direkte til modtager");
  const [useCustomerAddressForDelivery, setUseCustomerAddressForDelivery] = useState(true);
  const [createCustomerProfile, setCreateCustomerProfile] = useState(false);
  const [shipping, setShipping] = useState("");
  const [checkoutErrors, setCheckoutErrors] = useState<string[]>([]);
  const [checkoutSubmitting, setCheckoutSubmitting] = useState(false);
  const checkoutSubmittingRef = useRef(false);
  const [message, setMessage] = useState("");
  const [newsletterEmail, setNewsletterEmail] = useState("");
  const [newsletterStatus, setNewsletterStatus] = useState("");
  const [lastOrder, setLastOrder] = useState<SavedOrder | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState("");
  const [selectedBuilderVariants, setSelectedBuilderVariants] = useState<Record<string, string>>({});
  const [editingCartLineId, setEditingCartLineId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const categories = useMemo(() => ["Alle", ...Array.from(new Set(products.map((product) => product.category)))], [products]);
  const occasions = useMemo(
    () => ["Alle", ...Array.from(new Set(products.flatMap((product) => product.occasions)))],
    [products]
  );
  const eligibleProducts = products.filter((product) => product.giftbox && product.status === "Live" && isProductAvailable(product));
  const moveFilters = ["Alle", "Leggings", "Toppe & sports-bh’er", "Hoodies & cardigans"];
  const categoryProducts = category === "Alle" ? products : products.filter((product) => product.category === category);
  const filteredProducts = category === "Move" && moveFilter !== "Alle"
    ? categoryProducts.filter((product) => moveProductType(product.title) === moveFilter)
    : categoryProducts;
  const productCards: ProductCardItem[] = filteredProducts.flatMap((product) => {
    const variants = publicVariants(product.variants);
    if (!variants.length || product.category === "Move") {
      return [{
        key: product.id,
        product,
        title: product.title,
        description: product.description,
        price: product.price,
        meta: `${product.brand} · ${product.category}`
      }];
    }

    return variants.map((variant) => ({
      key: `${product.id}-${variant.id}`,
      product,
      variant,
      title: `${product.title} - ${variant.title}`,
      description: product.description,
      price: variant.price,
      meta: `${product.brand} · Farve: ${variant.title}`
    }));
  });
  const selectedProduct = products.find((product) => product.id === selectedProductId) || null;
  const selectedMoveSeries = selectedProduct?.category === "Move" ? moveSeries(selectedProduct.title) : "";
  const matchingMoveProducts = selectedMoveSeries
    ? products.filter((product) =>
        product.id !== selectedProduct?.id &&
        product.category === "Move" &&
        moveSeries(product.title) === selectedMoveSeries
      )
    : [];
  const selectedProductSpecs = selectedProduct ? productSpecs(selectedProduct) : [];
  const selectedProductVariants = publicVariants(selectedProduct?.variants);
  const selectedProductVariant =
    selectedProductVariants.find((variant) => variant.id === selectedVariantId) || null;
  const selectedProductVariantUnavailable = !!selectedProduct && (!isProductAvailable(selectedProduct) || (!!selectedProductVariant && selectedProductVariant.stock <= 0));
  const selectedProductStockConflict = !!selectedProduct && canAddProduct(selectedProduct, selectedProductVariant?.id) && exceedsCartStock(cart, [{ ...selectedProduct, selectedVariant: selectedProductVariant }]);
  const selectedProductPrice = selectedProductVariant?.price ?? selectedProduct?.price ?? 0;
  const filteredBuilderProducts =
    occasion === "Alle" ? eligibleProducts : eligibleProducts.filter((product) => product.occasions.includes(occasion));
  const selectedProducts = selected.map((id) => products.find((product) => product.id === id)).filter(Boolean) as Product[];
  const selectedBuilderItems = selectedProducts.map((product) => {
    const variants = publicVariants(product.variants);
    const selectedVariant = variants.find((variant) => variant.id === selectedBuilderVariants[product.id]) || null;
    const item: CartItem = selectedVariant
      ? { ...product, price: selectedVariant.price, stock: selectedVariant.stock, sku: selectedVariant.sku, image: selectedVariant.image || product.image, selectedVariant }
      : product;
    return { product, variants, selectedVariant, item };
  });
  const missingBuilderVariant = selectedBuilderItems.some(({ variants, selectedVariant }) => variants.length > 0 && !selectedVariant);
  const builderStockConflict = !missingBuilderVariant && exceedsCartStock(cart, selectedBuilderItems.map(({ item }) => item), editingCartLineId);
  const unavailableBuilderItem = selectedBuilderItems.some(({ product, selectedVariant }) => !canAddProduct(product, selectedVariant?.id));
  const customGiftboxTotal = selectedBuilderItems.reduce((sum, { item }) => sum + item.price, 0) + boxPrice;
  const cartTotal = cart.reduce((sum, line) => sum + line.total, 0);
  const cartProductsTotal = cart.reduce((sum, line) => sum + line.items.reduce((itemSum, item) => itemSum + item.price, 0), 0);
  const cartPackagingTotal = Math.max(0, cartTotal - cartProductsTotal);
  const cartProductCount = cart.reduce((sum, line) => sum + line.items.length, 0);
  const isDirectDelivery = deliveryMethod === "Send direkte til modtager";
  const isPickup = deliveryMethod === "Afhentes / aftales";
  const shippingFee = isPickup || cart.length === 0 ? 0 : deliveryShippingPrice;
  const checkoutTotal = cartTotal + shippingFee;
  const shippingLabel = isPickup ? "0 kr." : money(shippingFee);
  const useBillingAsDelivery = deliveryMethod === "Send til mig" && useCustomerAddressForDelivery;
  const deliveryNameLabel = isDirectDelivery ? "Modtagers navn" : "Dit navn";
  const deliveryAddressLabel = isDirectDelivery ? "Modtagers adresse" : "Din adresse";
  const deliverySummaryLabel = isDirectDelivery ? "Modtager" : isPickup ? "Kontaktperson" : "Leveres til";
  const effectiveDeliveryName = useBillingAsDelivery ? customerName : recipientName;
  const effectiveDeliveryAddress = useBillingAsDelivery ? customerAddress : recipientAddress;
  const effectiveDeliveryPostcode = useBillingAsDelivery ? customerPostcode : recipientPostcode;
  const effectiveDeliveryCity = useBillingAsDelivery ? customerCity : recipientCity;
  const averageMargin = products.length
    ? Math.round(products.reduce((sum, product) => sum + margin(product), 0) / products.length)
    : 0;
  const currentPolicy = view in policyCatalog ? policyCatalog[view as PolicyView] : null;
  const cartTrackingItems: TrackingCartItem[] = useMemo(
    () => cart.map((line) => ({
      title: line.title,
      total: line.total,
      products: line.items.map((item) => cartItemLabel(item)),
      source: line.source?.type || "ukendt"
    })),
    [cart]
  );

  async function trackActivity(event: "view" | "cart" | "checkout_started" | "converted" = "view", orderNumber = "") {
    if (!visitorSessionId) return;
    if (!hasAnalyticsConsent()) return;

    const payload = {
      sessionId: visitorSessionId,
      view,
      path: window.location.pathname + window.location.search + window.location.hash,
      referrer: document.referrer,
      event,
      orderNumber,
      cart: {
        giftCount: cart.length,
        itemCount: cartProductCount,
        total: checkoutTotal,
        items: cartTrackingItems
      },
      contact: {
        name: customerName,
        email: customerEmail,
        phone: customerPhone
      }
    };

    try {
      await fetch("/api/activity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true
      });
    } catch {
      // Tracking må aldrig blokere køb eller navigation.
    }
  }

  useEffect(() => {
    const storedSessionId = window.localStorage.getItem(visitorSessionStorageKey);
    if (storedSessionId) {
      setVisitorSessionId(storedSessionId);
      return;
    }

    const nextSessionId = `v-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    window.localStorage.setItem(visitorSessionStorageKey, nextSessionId);
    setVisitorSessionId(nextSessionId);
  }, []);

  useEffect(() => {
    const storedCart = window.localStorage.getItem(cartStorageKey);
    try {
      const parsed = storedCart ? JSON.parse(storedCart) as CartLine[] : [];
      if (Array.isArray(parsed)) setCart(parsed);
    } catch {
      window.localStorage.removeItem(cartStorageKey);
    } finally {
      setCartRestored(true);
    }
  }, []);

  useEffect(() => {
    if (!cartRestored) return;
    window.localStorage.setItem(cartStorageKey, JSON.stringify(cart));
  }, [cart, cartRestored]);

  useEffect(() => {
    if (!visitorSessionId) return;
    const timeout = window.setTimeout(() => {
      void trackActivity(cart.length ? "cart" : "view");
    }, 650);
    return () => window.clearTimeout(timeout);
  }, [
    visitorSessionId,
    view,
    cartTrackingItems,
    cart.length,
    cartProductCount,
    checkoutTotal,
    customerName,
    customerEmail,
    customerPhone
  ]);

  useEffect(() => {
    function handleConsentChange() {
      void trackActivity(cart.length ? "cart" : "view");
    }

    window.addEventListener("greenplanet-consent-change", handleConsentChange);
    return () => window.removeEventListener("greenplanet-consent-change", handleConsentChange);
  }, [visitorSessionId, cart.length, cartProductCount, checkoutTotal, view, customerName, customerEmail, customerPhone]);

  useEffect(() => {
    let cancelled = false;

    async function loadSupabaseData() {
      try {
        const response = await fetch("/api/storefront/catalog", { headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error(`Kataloget svarede ${response.status}`);
        const catalog = await response.json() as {
          products: SupabaseProductRow[];
          giftboxes: SupabaseGiftboxRow[];
          links: SupabaseGiftboxLinkRow[];
          pages: SupabasePageRow[];
        };
        const productRows = catalog.products;
        const giftboxRows = catalog.giftboxes;
        const linkRows = catalog.links;
        const pageRows = catalog.pages;

        if (cancelled) return;

        const loadedProducts = productRows.map(fromSupabaseProduct);
        const productIdsByGiftbox = linkRows.reduce<Record<string, string[]>>((groups, link) => {
          const giftboxId = link.giftboxes?.legacy_id;
          const productId = link.products?.legacy_id;
          if (!giftboxId || !productId) return groups;
          return { ...groups, [giftboxId]: [...(groups[giftboxId] || []), productId] };
        }, {});

        const loadedGiftboxes = giftboxRows.map((row) => ({
          id: row.legacy_id || row.slug,
          title: row.title,
          category: row.category,
          description: polishDanishProductCopy(row.description),
          productIds: productIdsByGiftbox[row.legacy_id || row.slug] || [],
          note: row.note || "",
          recipient: row.recipient || "",
          occasion: row.occasion || "",
          packing: row.packing || "",
          cardText: row.card_text || "",
          delivery: row.delivery || "",
          why: row.why || "",
          details: row.details || []
        }));

        const loadedPolicies = pageRows.reduce<Record<PolicyView, PolicyPage>>((pages, row) => {
          if (!publicViews.includes(row.slug)) return pages;
          return {
            ...pages,
            [row.slug]: {
              eyebrow: row.eyebrow || pages[row.slug]?.eyebrow || "Info",
              title: row.title,
              intro: row.intro || "",
              sections: row.sections || []
            }
          };
        }, defaultPolicyPages);

        if (loadedProducts.length) setProducts(loadedProducts);
        if (loadedGiftboxes.length) setGiftboxCatalog(loadedGiftboxes);
        setPolicyCatalog(loadedPolicies);
      } catch (error) {
        console.warn("Kunne ikke hente Supabase-data, bruger lokal fallback.", error);
      }
    }

    loadSupabaseData();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedProduct?.variants?.some((variant) => variant.id === selectedVariantId)) {
      setSelectedVariantId("");
    }
  }, [selectedProduct?.id, selectedProduct?.variants, selectedVariantId]);

  useEffect(() => {
    if (!visitorSessionId) return;

    const params = new URLSearchParams(window.location.search);
    const payment = params.get("payment");
    const orderNumber = params.get("order");
    if (!payment) return;

    if (payment === "success") {
      const storedOrders = window.localStorage.getItem(orderStorageKey);
      let matchingOrder: SavedOrder | null = null;

      try {
        const parsed = storedOrders ? JSON.parse(storedOrders) as SavedOrder[] : [];
        matchingOrder = Array.isArray(parsed) ? parsed.find((order) => order.id === orderNumber) || null : null;
      } catch {
        matchingOrder = null;
      }

      if (matchingOrder) {
        setLastOrder(matchingOrder);
      } else if (orderNumber) {
        setLastOrder({
          id: orderNumber,
          createdAt: new Date().toISOString(),
          lines: [],
          total: 0,
          customer: { name: "", email: "", phone: "", address: "", postcode: "", city: "" },
          delivery: { method: "", recipientName: "", address: "", postcode: "", city: "", requestedDate: "", note: "" }
        });
      }

      resetCheckout();
      void trackActivity("converted", orderNumber || "");
      if (orderNumber) void trackVerifiedPurchase(orderNumber);
      setView("confirmation");
      window.history.replaceState({}, "", "/");
    }

    if (payment === "cancelled") {
      setView("orders");
      window.history.replaceState({}, "", "/#orders");
    }
  }, [visitorSessionId]);

  useEffect(() => {
    function applyHash() {
      const hash = window.location.hash.replace("#", "");
      const categoryHash = { baby: "Baby & barsel", wellness: "Naturlig beauty", move: "Move" }[hash];
      if (categoryHash) {
        setCategory(categoryHash);
        setView("products");
      } else if (publicViews.includes(hash as (typeof publicViews)[number])) {
        setView(hash as View);
      }
    }

    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  useEffect(() => {
    if (skipInitialHashSync.current) {
      skipInitialHashSync.current = false;
      return;
    }

    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    setMobileMenuOpen(false);

    if (view === "confirmation" || view === "product" || view === "import") return;
    const categoryHash = category === "Baby & barsel" ? "baby" : category === "Naturlig beauty" ? "wellness" : category === "Move" ? "move" : "products";
    const nextHash = view === "home" ? "" : view === "products" ? `#${categoryHash}` : `#${view}`;
    if (window.location.hash !== nextHash) {
      window.history.pushState({}, "", nextHash ? `/${nextHash}` : "/");
    }
  }, [view, category, selectedProductId]);

  function giftboxProducts(giftbox: Giftbox) {
    return giftbox.productIds.map((id) => products.find((product) => product.id === id)).filter(Boolean) as Product[];
  }

  function giftboxTotal(giftbox: Giftbox) {
    return giftboxProducts(giftbox).reduce((sum, product) => sum + product.price, 0) + boxPrice;
  }

  function openProductDetail(product: Product, variant?: ProductVariant) {
    const price = variant?.price ?? product.price;
    sendEcommerceEvent("view_item", ecommercePayload(price, [analyticsItem({ id: product.id, title: product.title, brand: product.brand, price, variant: variant?.title })]));
    setSelectedProductId(product.id);
    setSelectedVariantId(variant?.id || "");
    setView("product");
  }

  function setBuilderVariant(productId: string, variantId: string) {
    setSelectedBuilderVariants((current) => ({ ...current, [productId]: variantId }));
  }

  function toggleBuilderProduct(product: Product) {
    setSelected((current) => {
      if (current.includes(product.id)) {
        setSelectedBuilderVariants((variants) => {
          const next = { ...variants };
          delete next[product.id];
          return next;
        });
        return current.filter((id) => id !== product.id);
      }
      return [...current, product.id].slice(0, 6);
    });
  }

  function addGiftboxToCart(giftbox: Giftbox) {
    const items = giftboxProducts(giftbox);
    if (!cartRestored || !items.length || items.length !== giftbox.productIds.length || items.some((item) => !canAddProduct(item)) || exceedsCartStock(cart, items)) return;
    setCart((current) => exceedsCartStock(current, items) ? current : [
      ...current,
      {
          id: `cart-${Date.now()}-${giftbox.id}`,
          title: giftbox.title,
          note: giftbox.note,
          cardText: "",
          items,
          total: giftboxTotal(giftbox),
          source: {
            type: "giftbox",
            giftboxId: giftbox.id,
            selectedIds: items.map((item) => item.id),
            selectedVariants: {}
          }
      }
    ]);
    sendEcommerceEvent("add_to_cart", ecommercePayload(giftboxTotal(giftbox), items.map((item) => analyticsItem({ id: item.id, title: item.title, brand: item.brand, price: item.price }))));
    setView("orders");
  }

  function addCustomGiftboxToCart() {
    const items = selectedBuilderItems.map(({ item }) => item);
    if (!cartRestored || unavailableBuilderItem || !selectedBuilderItems.length || exceedsCartStock(cart, items, editingCartLineId)) return;
    setCart((current) => {
      if (exceedsCartStock(current, items, editingCartLineId)) return current;
      const existing = editingCartLineId ? current.find((line) => line.id === editingCartLineId) : null;
      const updatedLine: CartLine = {
        id: existing?.id || `cart-${Date.now()}-custom`,
        title: existing?.title || "Byg-selv gaveæske",
        note: message,
        cardText: message,
        items: selectedBuilderItems.map(({ item }) => item),
        total: customGiftboxTotal,
        source: {
          type: "custom",
          selectedIds: selectedBuilderItems.map(({ product }) => product.id),
          selectedVariants: selectedBuilderVariants
        }
      };

      return existing
        ? current.map((line) => line.id === existing.id ? updatedLine : line)
        : [...current, updatedLine];
    });
    sendEcommerceEvent("add_to_cart", ecommercePayload(customGiftboxTotal, selectedBuilderItems.map(({ item }) => analyticsItem({ id: item.id, title: item.title, brand: item.brand, price: item.price, variant: item.selectedVariant?.title }))));
    setEditingCartLineId(null);
    setMessage("");
    setView("orders");
  }

  function editCartGiftbox(line: CartLine) {
    const selectedIds = Array.from(new Set(line.source?.selectedIds?.length ? line.source.selectedIds : line.items.map((item) => item.id)));
    const variantsFromItems = line.items.reduce<Record<string, string>>((acc, item) => {
      if (item.selectedVariant?.id) acc[item.id] = item.selectedVariant.id;
      return acc;
    }, {});

    setSelected(selectedIds);
    setSelectedBuilderVariants({ ...variantsFromItems, ...(line.source?.selectedVariants || {}) });
    setMessage(line.cardText || "");
    setEditingCartLineId(line.id);
    setView("builder");
  }

  function cartItemLabel(item: CartItem) {
    return item.selectedVariant ? `${item.title} · ${item.selectedVariant.title}` : item.title;
  }

  function lineProductsTotal(line: CartLine) {
    return line.items.reduce((sum, item) => sum + item.price, 0);
  }

  function lineBoxTotal(line: CartLine) {
    return Math.max(0, line.total - lineProductsTotal(line) - cardPrice);
  }

  function addProductToCart(product: Product, variant?: ProductVariant | null) {
    if (!cartRestored || !canAddProduct(product, variant?.id)) return;
    const item: CartItem = variant
      ? { ...product, price: variant.price, stock: variant.stock, sku: variant.sku, image: variant.image || product.image, selectedVariant: variant }
      : product;

    if (exceedsCartStock(cart, [item])) return;
    sendEcommerceEvent("add_to_cart", ecommercePayload(item.price, [analyticsItem({ id: item.id, title: item.title, brand: item.brand, price: item.price, variant: item.selectedVariant?.title })]));
    setCart((current) => exceedsCartStock(current, [item]) ? current : [
      ...current,
        {
          id: `cart-${Date.now()}-${product.id}${variant ? `-${variant.id}` : ""}`,
          title: cartItemLabel(item),
          note: product.brand,
          cardText: "",
          items: [item],
          total: item.price,
          source: {
            type: "product",
            selectedIds: [product.id],
            selectedVariants: variant ? { [product.id]: variant.id } : {}
          }
      }
    ]);
  }

  function updateCartCardText(id: string, cardText: string) {
    setCart((current) => current.map((line) => line.id === id ? { ...line, cardText } : line));
  }

  function removeCartLine(line: CartLine) {
    sendEcommerceEvent("remove_from_cart", ecommercePayload(line.total, cartAnalyticsItems([line])));
    setCart((current) => current.filter((item) => item.id !== line.id));
  }

  function resetCheckout() {
    setCart([]);
    setCustomerName("");
    setCustomerEmail("");
    setCustomerPhone("");
    setCustomerAddress("");
    setCustomerPostcode("");
    setCustomerCity("");
    setRecipientName("");
    setRecipientAddress("");
    setRecipientPostcode("");
    setRecipientCity("");
    setDeliveryDate("");
    setDeliveryMethod("Send direkte til modtager");
    setUseCustomerAddressForDelivery(true);
    setCreateCustomerProfile(false);
    setShipping("");
    setCheckoutErrors([]);
  }

  function validateCheckout() {
    const errors: string[] = [];

    if (!cart.length) errors.push("Kurven er tom.");
    if (!customerName.trim()) errors.push("Skriv bestillers navn.");
    if (!isValidEmail(customerEmail)) errors.push("Skriv en gyldig e-mail til ordrebekræftelse.");
    if (!customerPhone.trim()) errors.push("Skriv telefonnummer, så vi kan kontakte dig ved spørgsmål.");
    if (!customerAddress.trim()) errors.push("Skriv bestillers adresse.");
    if (!customerPostcode.trim()) errors.push("Skriv bestillers postnummer.");
    if (!customerCity.trim()) errors.push("Skriv bestillers by.");

    if (!isPickup) {
      if (!effectiveDeliveryName.trim()) errors.push(isDirectDelivery ? "Skriv modtagers navn." : "Skriv navn på den, der skal modtage pakken.");
      if (!effectiveDeliveryAddress.trim()) errors.push(isDirectDelivery ? "Skriv modtagers adresse." : "Skriv leveringsadresse.");
      if (!effectiveDeliveryPostcode.trim()) errors.push("Skriv leveringspostnummer.");
      if (!effectiveDeliveryCity.trim()) errors.push("Skriv leveringsby.");
    }

    if (isPickup && !effectiveDeliveryName.trim()) errors.push("Skriv kontaktperson til afhentning/aftale.");

    setCheckoutErrors(errors);
    return errors.length === 0;
  }

  async function submitOrder() {
    if (checkoutSubmittingRef.current) return;
    if (!validateCheckout()) {
      window.setTimeout(() => document.querySelector(".checkout-errors")?.scrollIntoView({ behavior: "smooth", block: "center" }), 0);
      return;
    }
    checkoutSubmittingRef.current = true;
    setCheckoutSubmitting(true);

    const shippingLine: CartLine | null = shippingFee > 0 ? {
      id: `shipping-${Date.now()}`,
      title: "Fragt",
      note: deliveryMethod,
      cardText: "",
      items: [],
      total: shippingFee
    } : null;
    const orderLines = shippingLine ? [...cart, shippingLine] : cart;

    const orderPayload = {
      lines: orderLines,
      total: checkoutTotal,
      customer: {
        name: customerName,
        email: customerEmail,
        phone: customerPhone,
        address: customerAddress,
        postcode: customerPostcode,
        city: customerCity,
        createProfile: createCustomerProfile
      },
      delivery: {
        method: deliveryMethod,
        recipientName: effectiveDeliveryName,
        address: effectiveDeliveryAddress,
        postcode: effectiveDeliveryPostcode,
        city: effectiveDeliveryCity,
        requestedDate: deliveryDate,
        note: shipping
      }
    };

    let orderId = `GP-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${Math.floor(1000 + Math.random() * 9000)}`;

    let redirecting = false;
    try {
      sendEcommerceEvent("begin_checkout", ecommercePayload(checkoutTotal, cartAnalyticsItems(cart)));
      const response = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(orderPayload)
      });

      if (response.ok) {
        const saved = await response.json() as { orderNumber?: string; url?: string };
        if (saved.orderNumber) orderId = saved.orderNumber;

        const order: SavedOrder = {
          id: orderId,
          createdAt: new Date().toISOString(),
          ...orderPayload
        };

        const storedOrders = window.localStorage.getItem(orderStorageKey);
        let orders: SavedOrder[] = [];

        try {
          const parsed = storedOrders ? JSON.parse(storedOrders) : [];
          orders = Array.isArray(parsed) ? parsed : [];
        } catch {
          orders = [];
        }

        window.localStorage.setItem(orderStorageKey, JSON.stringify([order, ...orders]));
        void trackActivity("checkout_started", orderId);

        if (saved.url) {
          redirecting = true;
          window.location.href = saved.url;
          return;
        }

        window.alert("Betaling kunne ikke startes. Prøv igen eller kontakt Greenplanet.");
        return;
      } else {
        const details = await response.json().catch(() => ({ error: "Betaling kunne ikke startes" })) as { error?: string };
        window.alert(details.error || "Betaling kunne ikke startes. Prøv igen eller kontakt Greenplanet.");
        return;
      }
    } catch (error) {
      console.warn("Betaling kunne ikke startes.", error);
      window.alert("Betaling kunne ikke startes. Prøv igen eller kontakt Greenplanet.");
      return;
    } finally {
      if (!redirecting) {
        checkoutSubmittingRef.current = false;
        setCheckoutSubmitting(false);
      }
    }
  }

  function importRows() {
    const rows = parseCsv(csvText);
    const imported = rows.map((row, index) => {
      const brand = row.brand || row.Brandnavn || row.Brand || "Ukendt brand";
      const title = row.title || row.Produktnavn || row.Product || row.name || "Unavngivet produkt";
      const inferredCategory = inferCategory(brand, title);
      return {
        id: `import-${Date.now()}-${index}`,
        title,
        brand,
        category: row.category || row.Category || inferredCategory,
        tags: String(row.tags || "").split(";").filter(Boolean),
        description: row.short_description || row.Produktbeskrivelse || row.description || "Importer produkttekst og rediger senere.",
        cost: parsePrice(row.cost_price || row.wholesale_price || row.Engrospris || row.cost),
        price: parsePrice(row.retail_price || row.Udsalgspris || row.price),
        stock: Number(row.stock || row.Antal || 0),
        sku: row.sku || row.SKU || "",
        image: row.image_urls || row["Billed-URL"] || row.image || "",
        giftbox: String(row.giftbox_eligible || (inferredCategory === "Move" ? "no" : "yes")).toLowerCase() !== "no",
        occasions: String(
          row.occasions ||
            (inferredCategory === "Baby & barsel"
              ? "Barsel;Baby gave"
              : inferredCategory === "Naturlig beauty"
                ? "Wellness;Rolig weekend"
                : "Gave")
        )
          .split(";")
          .map((item) => item.trim())
          .filter(Boolean),
        shape: (["jar", "box", "pouch", "bottle"] as Product["shape"][])[index % 4],
        status: "Kladde" as const
      };
    });
    setProducts((current) => [...imported, ...current]);
    setCsvText("");
    setView("products");
  }

  async function subscribeNewsletter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = newsletterEmail.trim();
    if (!email) return;

    setNewsletterStatus("Tilmelder...");
    try {
      const response = await fetch("/api/newsletter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({ error: "Tilmelding kunne ikke gemmes." })) as { error?: string };
        setNewsletterStatus(data.error || "Tilmelding kunne ikke gemmes.");
        return;
      }

      setNewsletterEmail("");
      const data = await response.json() as { message?: string };
      setNewsletterStatus(data.message || "Tjek din indbakke og bekræft tilmeldingen.");
    } catch {
      setNewsletterStatus("Tilmelding kunne ikke gemmes lige nu.");
    }
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand"><GreenplanetLogo /></div>
        <button
          className="mobile-cart-shortcut"
          type="button"
          onClick={() => setView("orders")}
          aria-label={`Åbn kurv med ${cart.length} ${cart.length === 1 ? "gave" : "gaver"}`}
        >
          Kurv <span>{cart.length}</span>
        </button>
        <button
          className={`mobile-nav-toggle ${mobileMenuOpen ? "open" : ""}`}
          type="button"
          aria-expanded={mobileMenuOpen}
          aria-controls="shop-navigation"
          aria-label={mobileMenuOpen ? "Luk menu" : "Åbn menu"}
          onClick={() => setMobileMenuOpen((current) => !current)}
        >
          <span /><span /><span />
        </button>
        <nav className={`nav ${mobileMenuOpen ? "open" : ""}`} id="shop-navigation">
          {[
            ["home", "Forside", ""],
            ["giftboxes", "Gaveæsker", ""],
            ["baby", "Baby & barsel", ""],
            ["wellness", "Velvære", ""],
            ["move", "Move", ""],
            ["builder", "Byg selv", ""],
            ["orders", "Kurv", String(cart.length)]
          ].map(([id, label, count]) => {
            const productCategory = id === "baby" ? "Baby & barsel" : id === "wellness" ? "Naturlig beauty" : id === "move" ? "Move" : null;
            const isActive = productCategory ? view === "products" && category === productCategory : view === id;
            return (
              <button
                key={id}
                className={isActive ? "active" : ""}
                onClick={() => {
                  if (productCategory) setCategory(productCategory);
                  setView(productCategory ? "products" : id as View);
                }}
              >
                {label}{count && <span>{count}</span>}
              </button>
            );
          })}
        </nav>
        <p className="side-note">Personlige gaveæsker, velvære og activewear fra udvalgte brands.</p>
      </aside>

      <section className="main">
        <div className="content">
          {view === "home" && (
            <>
              <section className="hero home-photo-hero">
                <div className="hero-copy">
                  <span className="eyebrow">Gaveæsker til baby, barsel og ny mor</span>
                  <h1 className="big-title">Barsels- og babygaver i flotte gaveæsker</h1>
                  <p className="lead">
                    Vælg en færdig gaveæske eller sammensæt din egen. Vi pakker gaven og sender den med din personlige hilsen.
                  </p>
                  <div className="actions">
                    <Link className="btn primary" href="/gaveaesker">Se gaveæskerne</Link>
                    <button className="btn" onClick={() => setView("builder")}>Byg din egen</button>
                  </div>
                </div>
              </section>
      <section aria-label="Hoot Chat" style={{maxWidth:"48rem",margin:"1rem auto",padding:"0 1rem"}}>
        <details style={{border:"1px solid #c8d5ce",borderRadius:"12px",padding:"12px",background:"#f6f8f7",color:"#123c35"}}>
          <summary style={{cursor:"pointer",fontWeight:600}}>🦉 Spørg Noelle / Ask Noelle · Greenplanet</summary>
          {process.env.NEXT_PUBLIC_HOOT_CHAT_AI_ENABLED === "true" && !!process.env.NEXT_PUBLIC_HOOT_CHAT_TURNSTILE_SITE_KEY ? <>
            <HootAiPanel sitekey={process.env.NEXT_PUBLIC_HOOT_CHAT_TURNSTILE_SITE_KEY!} />
            <p style={{margin:"0.5rem 0"}}><a href="/hoot-ai">Åbn Noelle i fuld størrelse / Open Noelle ↗</a></p>
            <details><summary>Brug den digitale vejviser / Use the digital guide</summary>
              <iframe title="Noelle – Greenplanet, digital vejviser" src="/hoot-chat.html" sandbox="allow-scripts allow-top-navigation-by-user-activation" referrerPolicy="no-referrer" loading="lazy" style={{width:"100%",height:"min(70vh, 650px)",minHeight:"360px",border:"1px solid #c8d5ce",borderRadius:"8px",background:"#fff"}} />
            </details>
          </> : <>
            <p style={{fontSize:"0.9rem",margin:"0.75rem 0"}}>Digital vejviser. Del ikke personlige oplysninger. / Digital guide. Do not share personal information.</p>
            <iframe title="Noelle – Greenplanet" src="/hoot-chat.html" sandbox="allow-scripts allow-top-navigation-by-user-activation" referrerPolicy="no-referrer" loading="lazy" style={{width:"100%",height:"min(70vh, 650px)",minHeight:"360px",border:"1px solid #c8d5ce",borderRadius:"8px",background:"#fff"}} />
            <p style={{marginTop:"0.5rem"}}><a href="/hoot-chat.html">Åbn chatten i fuld størrelse / Open full chat ↗</a></p>
          </>}
        </details>
      </section>

              {giftboxCatalog.length > 0 && <section className="home-giftboxes" aria-labelledby="home-giftboxes-title">
                <div className="home-giftboxes-head"><span className="section-eyebrow">Udvalgte gaveæsker</span><h2 id="home-giftboxes-title">Vælg en gave</h2><Link href="/gaveaesker">Se alle gaveæsker</Link></div>
                <div className="home-giftboxes-grid">{giftboxCatalog.slice(0, 3).map((giftbox) => {
                  const items = giftboxProducts(giftbox);
                  return <Link className="home-giftbox" href={`/giftboxes/${giftbox.id}`} key={giftbox.id}>
                    <span className="home-giftbox-image">{items.slice(0, 3).map((item) => item.image && <img src={item.image} alt="" loading="lazy" key={item.id} />)}</span>
                    <span className="home-giftbox-title">{giftbox.title}</span>
                    <span className="home-giftbox-price">{money(giftboxTotal(giftbox))}</span>
                  </Link>;
                })}</div>
              </section>}
              <section className="stats">
                <Link className="stat" href="/babygaver">
                  <strong>Baby</strong><span>Blide produkter til den første tid</span>
                </Link>
                <Link className="stat" href="/gaveaesker">
                  <strong>Barsel</strong><span>Gaver til nye familier og nybagte mødre</span>
                </Link>
                <Link className="stat" href="/wellness">
                  <strong>Wellness</strong><span>Naturlige olier, ler og hudpleje</span>
                </Link>
                <Link className="stat" href="/move">
                  <strong>Move</strong><span>Yoga, træning og activewear i matchende sæt</span>
                </Link>
              </section>
              <Link className="home-move-feature" href="/move"><span>Greenplanet Move</span><strong>Activewear til bevægelse og hverdag</strong><em>Se Move</em></Link>
              <section className="seo-gift-guide" aria-labelledby="gift-guide-title">
                <div className="seo-gift-guide-head">
                  <span className="eyebrow">Find den rigtige gave</span>
                  <h2 id="gift-guide-title">Barselsgaver, babygaver og personlige gaveæsker</h2>
                  <p>
                    Greenplanet er til dig, der vil sende en barselsgave eller babygave uden at skulle sammensætte alt selv.
                    Vælg en færdig gaveæske eller byg din egen med produkter, personlig hilsen og direkte levering.
                  </p>
                </div>
                <div className="seo-gift-grid">
                  <article>
                    <h3>Barselsgave til nye forældre</h3>
                    <p>
                      En barselsgave må gerne være både praktisk og personlig. Vælg en færdig gaveæske med babypleje,
                      bløde tekstiler og en personlig hilsen, eller sammensæt din egen gave til familien.
                    </p>
                    <Link className="text-link" href="/gaveaesker">Se barselsgaver</Link>
                  </article>
                  <article>
                    <h3>Babygave til den første tid</h3>
                    <p>
                      Babygaver fra Greenplanet samler milde produkter, økologiske tekstiler og små brugbare gaver,
                      der passer til babyshower, barselsbesøg, dåb og velkommen-til-verden gaver.
                    </p>
                    <Link className="text-link" href="/babygaver">Se babygaver</Link>
                  </article>
                  <article>
                    <h3>Gaveæske til nybagt mor</h3>
                    <p>
                      Til den gravide eller nybagte mor kan du vælge en gaveæske med naturlig hudpleje, rosenvand,
                      olier og produkter, der passer til graviditet, barsel og lidt ekstra pleje i hverdagen.
                    </p>
                    <Link className="text-link" href="/gaveaesker">Find gave til ny mor</Link>
                  </article>
                  <article>
                    <h3>Byg selv gaveæske</h3>
                    <p>
                      Når gaven skal være mere personlig, kan du bygge din egen gaveæske, vælge produkter,
                      skrive korttekst og sende gaven direkte til modtageren uden prisbilag.
                    </p>
                    <button className="text-link" onClick={() => setView("builder")}>Byg din gaveæske</button>
                  </article>
                </div>
              </section>
            </>
          )}

          {view === "giftboxes" && (
            <section className="giftbox-section" aria-labelledby="giftbox-list-title">
              <header className="giftbox-intro">
                <span className="eyebrow">Klar til at give</span>
                <h1>Gaveæsker</h1>
                <p>Udvalgte produkter, pakket i Greenplanet-gaveæske med plads til din personlige hilsen.</p>
              </header>
              <h2 className="giftbox-list-title" id="giftbox-list-title">Udvalget</h2>
              <div className="giftbox-grid">
                {giftboxCatalog.map((giftbox) => {
                  const items = giftboxProducts(giftbox);
                  const hasVariants = items.some((item) => publicVariants(item.variants).length > 0);
                  const soldOut = items.some((item) => !isProductAvailable(item));
                  const stockConflict = !hasVariants && exceedsCartStock(cart, items);
                  return (
                    <GiftboxCard
                      key={giftbox.id}
                      giftbox={giftbox}
                      items={items}
                      total={giftboxTotal(giftbox)}
                      available={items.length > 0 && !soldOut}
                      detailLabel={hasVariants ? "Vælg farve" : undefined}
                      purchaseAction={!hasVariants ? (
                        <button className="btn primary" disabled={!cartRestored || !items.length || soldOut || stockConflict} onClick={() => addGiftboxToCart(giftbox)}>
                          {soldOut ? "Udsolgt" : stockConflict ? alreadyInCartLabel : "Læg i kurv"}
                        </button>
                      ) : undefined}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {view === "products" && (
            <section className={category === "Move" ? "move-collection" : undefined}>
              {category === "Move" && (
                <section className="move-hero" aria-labelledby="move-hero-title">
                  <img
                    className="move-hero-image"
                    src="/move/move-tropical-dark-hero-v1.png"
                    alt="Kvinde i Tropical Dark activewear på løbetur i en grøn park"
                  />
                  <div className="move-hero-shade" aria-hidden="true" />
                  <div className="move-hero-copy">
                    <span className="move-hero-eyebrow">Greenplanet Move</span>
                    <h2 id="move-hero-title">Activewear og athleisure</h2>
                    <p>Leggings, sports-bh’er, hoodies og bløde cardigans til yoga, løb, træning og ren afslapning.</p>
                    <button
                      className="btn move-hero-cta"
                      type="button"
                      onClick={() => document.getElementById("move-products")?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    >
                      Se kollektionen
                    </button>
                  </div>
                </section>
              )}
              <div className="section-head" id={category === "Move" ? "move-products" : undefined}>
                <h2>{category === "Move" ? "Move" : category === "Baby & barsel" ? "Baby & barsel" : category === "Naturlig beauty" ? "Velvære" : "Alle produkter"}</h2>
                <div className="filters">
                  {categories.map((item) => <button className={`chip ${category === item ? "active" : ""}`} key={item} onClick={() => setCategory(item)}>{item === "Naturlig beauty" ? "Velvære" : item}</button>)}
                </div>
              </div>
              {category === "Move" && (
                <div className="move-subfilters" role="group" aria-label="Filtrer Move-produkter">
                  {moveFilters.map((item) => (
                    <button
                      className={`move-subfilter ${moveFilter === item ? "active" : ""}`}
                      key={item}
                      type="button"
                      onClick={() => setMoveFilter(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              )}
              <div className="grid">
                {productCards.map((card) => {
                  const stockConflict = canAddProduct(card.product, card.variant?.id) && exceedsCartStock(cart, [{ ...card.product, selectedVariant: card.variant }]);
                  return <article className="card" key={card.key}>
                    <div className={`product-visual ${card.product.title.toLowerCase().includes("sports-bh") ? "sports-bra-visual" : ""}`}><ProductVisual product={card.product} variant={card.variant} /></div>
                    <div className="card-body">
                      <div className="meta">{card.meta}</div>
                      <h3>{card.title}</h3>
                      <p>{card.description}</p>
                      <div className="buy-row">
                        <span className="price">{money(card.price)}</span>
                        <div className="card-actions">
                          <button className="btn" onClick={() => openProductDetail(card.product, card.variant)}>Se detaljer</button>
                          <button
                            className="btn primary cart-cta"
                            onClick={() => {
                              if (card.variant) {
                                addProductToCart(card.product, card.variant);
                                return;
                              }
                              if (card.product.variants?.length) {
                                openProductDetail(card.product);
                                return;
                              }
                              addProductToCart(card.product);
                            }}
                            disabled={!cartRestored || stockConflict || (card.variant ? !canAddProduct(card.product, card.variant.id) : !isProductAvailable(card.product))}
                            aria-label={!isProductAvailable(card.product) || card.variant?.stock === 0 ? "Udsolgt" : stockConflict ? alreadyInCartLabel : card.product.category === "Move" && !card.variant ? "Vælg størrelse" : "Læg i kurv"}
                          >
                            {!isProductAvailable(card.product) || card.variant?.stock === 0 ? "Udsolgt" : stockConflict ? alreadyInCartLabel : card.product.category === "Move" && !card.variant ? "Vælg størrelse" : "Læg i kurv"}
                          </button>
                        </div>
                      </div>
                    </div>
                  </article>;
                })}
              </div>
            </section>
          )}

          {view === "product" && selectedProduct && (
            <section className="product-detail">
              <button className="btn back-btn" onClick={() => setView("products")}>Tilbage til produkter</button>
              <div className="product-detail-media panel">
                <ProductGallery product={selectedProduct} variant={selectedProductVariant} />
              </div>
              <div className="product-detail-info panel">
                <div className="meta">{selectedProduct.brand} · {selectedProduct.category}</div>
                <h2>{selectedProduct.title}</h2>
                <p className="lead">{selectedProduct.description}</p>
                <div className="detail-price">{money(selectedProductPrice)}</div>
                {selectedProductVariants.length > 0 && (
                  <div className="variant-picker">
                    <span>{selectedProduct.category === "Move" ? "Vælg størrelse" : "Vælg variant"}</span>
                    <div className="variant-options" role="listbox" aria-label={selectedProduct.category === "Move" ? "Vælg størrelse" : "Vælg variant"}>
                      {selectedProductVariants.map((variant) => (
                        <button
                          className={`variant-option ${selectedProductVariant?.id === variant.id ? "active" : ""}`}
                          key={variant.id}
                          onClick={() => setSelectedVariantId(variant.id)}
                          disabled={variant.stock <= 0}
                          type="button"
                          role="option"
                          aria-selected={selectedProductVariant?.id === variant.id}
                          style={{ ["--variant-color" as string]: variantColor(variant) || "#dfeade" }}
                        >
                          {selectedProduct.category !== "Move" && <span className="variant-swatch" />}
                          <strong>{variant.title}</strong>
                          <em>{money(variant.price)} · {variant.stock > 0 ? `${variant.stock} på lager` : "Ikke på lager"}</em>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="actions purchase-actions">
                  <button
                    className="btn primary"
                    disabled={!cartRestored || selectedProductStockConflict || (selectedProductVariants.length > 0 && !selectedProductVariant) || selectedProductVariantUnavailable}
                    onClick={() => addProductToCart(selectedProduct, selectedProductVariant)}
                  >
                    {selectedProductVariantUnavailable ? "Ikke på lager" : selectedProductStockConflict ? alreadyInCartLabel : selectedProductVariants.length > 0 && !selectedProductVariant ? (selectedProduct.category === "Move" ? "Vælg størrelse først" : "Vælg variant først") : "Læg i kurv"}
                  </button>
                  {selectedProduct.giftbox && <button className="btn" onClick={() => {
                    setSelected((current) => current.includes(selectedProduct.id) ? current : [...current, selectedProduct.id].slice(0, 6));
                    if (selectedProductVariant) setBuilderVariant(selectedProduct.id, selectedProductVariant.id);
                    setView("builder");
                  }} disabled={(selectedProductVariants.length > 0 && !selectedProductVariant) || selectedProductVariantUnavailable}>
                    {selectedProductVariantUnavailable ? "Ikke på lager" : selectedProductVariants.length > 0 && !selectedProductVariant ? "Vælg farve først" : "Brug i byg-selv"}
                  </button>}
                </div>
                {matchingMoveProducts.length > 0 && (
                  <section className="matching-products" aria-labelledby="matching-products-title">
                    <div className="matching-products-head">
                      <span className="section-eyebrow">Samme serie</span>
                      <h3 id="matching-products-title">Passer sammen med</h3>
                    </div>
                    <div className="matching-products-list">
                      {matchingMoveProducts.map((product) => (
                        <button
                          className="matching-product"
                          key={product.id}
                          type="button"
                          onClick={() => openProductDetail(product)}
                        >
                          <span className="matching-product-image"><ProductVisual product={product} /></span>
                          <span className="matching-product-copy">
                            <strong>{product.title}</strong>
                            <em>{money(product.price)}</em>
                          </span>
                          <span className="matching-product-action">Se produkt</span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
                <h3 className="spec-title">Produkt egenskaber</h3>
                <div className="detail-list">
                  {selectedProductSpecs.map((spec) => (
                    <div key={spec.label}><span>{spec.label}</span><strong>{spec.value}</strong></div>
                  ))}
                </div>
                <div className="tag-row">
                  {selectedProduct.occasions.map((item) => <span key={item}>{item}</span>)}
                </div>

              </div>
            </section>
          )}

          {view === "builder" && (
            <section className="builder-section">
              <div className="section-head builder-head">
                <div>
                  <span className="section-eyebrow">Skabt af dig</span>
                  <h2>Byg din gaveæske</h2>
                  <p>Vælg op til seks produkter, skriv din hilsen og se den samlede pris, mens du bygger gaven.</p>
                </div>
                <div className="filters">
                  {occasions.map((item) => <button className={`chip ${occasion === item ? "active" : ""}`} key={item} onClick={() => setOccasion(item)}>{item}</button>)}
                </div>
              </div>
              <div className="builder">
                <aside className="panel sticky builder-preview-panel" id="builder-summary">
                  <div className="builder-panel-head">
                    <div>
                      <span className="eyebrow">Din gaveæske</span>
                      <h3>{selectedBuilderItems.length ? `${selectedBuilderItems.length} valgte produkter` : "Klar til at blive fyldt"}</h3>
                    </div>
                    <strong>{money(customGiftboxTotal)}</strong>
                  </div>
                  <div className="box-preview">
                    <div className="selected-items">
                      {selectedBuilderItems.length ? selectedBuilderItems.map(({ product, item, selectedVariant }) => (
                        <div className="selected-mini image-mini builder-mini" key={product.id} title={selectedVariant ? `${product.title} - ${selectedVariant.title}` : product.title}>
                          {item.image ? <img alt={selectedVariant ? `${product.title} - ${selectedVariant.title}` : product.title} src={item.image} /> : <span>{product.brand.split(" ")[0]}</span>}
                        </div>
                      )) : (
                        <div className="builder-empty-preview">
                          <strong>Vælg produkter</strong>
                          <span>De vises her som indhold i æsken</span>
                        </div>
                      )}
                    </div>
                    <div className="paper" /><div className="crate" />
                  </div>
                  <div className="summary">
                    <div className="builder-selected-list">
                      <div className="builder-list-head">
                        <strong>Indhold i æsken</strong>
                        <span>{selectedBuilderItems.length}/6 produkter</span>
                      </div>
                      {selectedBuilderItems.length ? selectedBuilderItems.map(({ product, variants, selectedVariant, item }) => (
                        <div className={`builder-selected-product ${variants.length > 0 && !selectedVariant ? "needs-variant" : ""}`} key={product.id}>
                          <div className="builder-selected-thumb">
                            {item.image ? <img alt={selectedVariant ? `${product.title} - ${selectedVariant.title}` : product.title} src={item.image} /> : <span>{product.brand.slice(0, 1)}</span>}
                            {selectedVariant && <span className="builder-variant-dot" style={{ background: variantColor(selectedVariant) || undefined }} />}
                          </div>
                          <div>
                            <span>{product.brand}</span>
                            <b>{product.title}</b>
                            {variants.length > 0 && !selectedVariant && <small>Vælg farve</small>}
                            {variants.length > 0 && (
                              <label className="builder-variant-select">
                                <span>Farve</span>
                                <select value={selectedVariant?.id || ""} onChange={(event) => setBuilderVariant(product.id, event.target.value)}>
                                  <option value="">Vælg farve</option>
                                  {variants.map((variant) => (
                                    <option key={variant.id} value={variant.id} disabled={variant.stock <= 0}>
                                      {variant.title} · {variant.stock > 0 ? `${variant.stock} på lager` : "Ikke på lager"}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                          </div>
                          <em>{money(item.price)}</em>
                          <button
                            aria-label={`Fjern ${product.title}`}
                            onClick={() => toggleBuilderProduct(product)}
                            type="button"
                          >
                            ×
                          </button>
                        </div>
                      )) : (
                        <p>Vælg op til 6 produkter fra listen.</p>
                      )}
                    </div>
                    <label className="builder-card-message">
                      <span>Korttekst</span>
                      <textarea value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Skriv hilsen på kortet..." />
                    </label>
                    <div className="builder-price-breakdown">
                      <strong>Prisopdeling</strong>
                      {selectedBuilderItems.map(({ product, selectedVariant, item }) => (
                        <div key={product.id}>
                          <span>{selectedVariant ? `${product.title} · ${selectedVariant.title}` : product.title}</span>
                          <em>{money(item.price)}</em>
                        </div>
                      ))}
                      {!selectedProducts.length && <p>Vælg produkter for at se prisen.</p>}
                      <div><span>Gaveæske og kort</span><em>{money(boxPrice)}</em></div>
                      <div className="total"><span>Total gaveæske</span><em>{money(customGiftboxTotal)}</em></div>
                    </div>
                    {missingBuilderVariant && <p className="builder-warning">Vælg farve på alle produkter med varianter, før gaveæsken lægges i kurven.</p>}
                    {!missingBuilderVariant && unavailableBuilderItem && <p className="builder-warning">Et valgt produkt er ikke længere på lager. Fjern det eller vælg en anden variant.</p>}
                    {!unavailableBuilderItem && builderStockConflict && <p className="builder-warning" role="status">Et produkt er allerede valgt i det tilgængelige antal i din kurv. Fjern varen fra kurven, eller vælg en anden variant.</p>}
                    <button className="btn primary" disabled={!cartRestored || builderStockConflict || unavailableBuilderItem || !selectedBuilderItems.length} onClick={addCustomGiftboxToCart}>
                      {missingBuilderVariant ? "Vælg farve først" : builderStockConflict ? alreadyInCartLabel : editingCartLineId ? "Gem ændringer" : "Læg i kurv"}
                    </button>
                  </div>
                </aside>
                <div className="builder-mobile-total">
                  <div>
                    <span>Din gaveæske</span>
                    <strong>{selectedBuilderItems.length} produkter · {money(customGiftboxTotal)}</strong>
                  </div>
                  <button className="btn primary" disabled={!selectedBuilderItems.length} onClick={() => document.getElementById("builder-summary")?.scrollIntoView({ behavior: "auto", block: "start" })}>
                    Se din æske
                  </button>
                </div>
                <div className="builder-catalog-head">
                  <div><span className="section-eyebrow">Udvalgte produkter</span><h3>Vælg indhold</h3></div>
                </div>
                <div className="grid builder-product-grid">
                  {filteredBuilderProducts.map((product) => (
                    <article className={`card builder-product-card ${selected.includes(product.id) ? "selected" : ""}`} key={product.id}>
                      <div className="product-visual"><ProductVisual product={product} /></div>
                      <div className="card-body">
                        <div className="meta">{product.brand}</div>
                        <h3>{product.title}</h3>
                        <div className="buy-row">
                          <span className="price">{money(product.price)}</span>
                          <button
                            className={`btn ${selected.includes(product.id) ? "primary" : ""}`}
                            onClick={() => toggleBuilderProduct(product)}
                          >
                            {selected.includes(product.id) ? "Valgt" : "Vælg"}
                          </button>
                        </div>
                        <button className="btn detail-link" onClick={() => { setSelectedProductId(product.id); setView("product"); }}>Se detaljer</button>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            </section>
          )}

          {view === "import" && (
            <section className="split">
              <div className="panel">
                <h2>Produktimport</h2>
                <textarea value={csvText} onChange={(event) => setCsvText(event.target.value)} placeholder="Indsæt CSV fra leverandør..." />
                <button className="btn primary" onClick={importRows}>Importer som kladder</button>
              </div>
              <div className="panel">
                <h3>Admin-flow</h3>
                <p>Importerede varer bliver kladder, så du kan rette tekst, pris og gaveegnethed, før de vises i shoppen.</p>
              </div>
            </section>
          )}

          {view === "orders" && (
            <section className="split">
              <div className="panel">
                <div className="checkout-head">
                  <div>
                    <span className="eyebrow">Checkout</span>
                    <h2>Kurv og bestilling</h2>
                  </div>
                  <span className="checkout-count">{cart.length} vare{cart.length === 1 ? "" : "r"}</span>
                </div>
                {cart.length ? cart.map((line) => (
                  <div className="cart-line" key={line.id}>
                    <div className="summary-row line">
                      <span className="cart-line-name">
                        {line.items[0]?.image && <img src={line.items[0].image} alt="" />}
                        <span>{line.title}<small>{line.items.length} produkt{line.items.length === 1 ? "" : "er"}</small></span>
                      </span>
                      <strong>
                        {money(line.total)}
                        <span className="cart-line-actions">
                          {(line.source?.type === "custom" || line.source?.type === "giftbox" || line.items.length > 1) && <button className="chip" onClick={() => editCartGiftbox(line)}>Rediger</button>}
                          <button className="chip" onClick={() => removeCartLine(line)}>Fjern</button>
                        </span>
                      </strong>
                    </div>
                    {(line.items.length > 1 || lineBoxTotal(line) > 0) && <details className="cart-contents"><summary>Se indhold og prisopdeling</summary><div className="cart-breakdown">
                      {line.items.map((item) => (
                        <div key={`${line.id}-price-${item.id}-${item.selectedVariant?.id || "standard"}`}>
                          <span>{cartItemLabel(item)}</span>
                          <strong>{money(item.price)}</strong>
                        </div>
                      ))}
                      {lineBoxTotal(line) > 0 && (
                        <div>
                          <span>Gaveæske/kasse</span>
                          <strong>{money(lineBoxTotal(line))}</strong>
                        </div>
                      )}
                      {line.items.length > 0 && (
                        <div>
                          <span>Kort</span>
                          <strong>{cardPrice > 0 ? money(cardPrice) : "Inkluderet"}</strong>
                        </div>
                      )}
                    </div></details>}
                    <label className="cart-card-text">
                      <span>Korttekst til denne gave</span>
                      <textarea
                        value={line.cardText || ""}
                        onChange={(event) => updateCartCardText(line.id, event.target.value)}
                        placeholder="Skriv en personlig hilsen, fx Kære Maja, stort tillykke med den lille..."
                      />
                    </label>
                  </div>
                )) : <div className="empty">Kurven er tom.</div>}
                <div className="checkout-totals">
                  <div><span>Produkter</span><strong>{money(cartProductsTotal)}</strong></div>
                  <div><span>Gaveæske/kasse</span><strong>{money(cartPackagingTotal)}</strong></div>
                  <div><span>Kort</span><strong>{cardPrice > 0 ? money(cardPrice * cart.length) : "Inkluderet"}</strong></div>
                  <div><span>Fragt</span><strong>{shippingLabel}</strong></div>
                  <div className="checkout-total-row"><span>Total inkl. fragt</span><strong>{money(checkoutTotal)}</strong></div>
                </div>
                <div className="checkout-section">
                  <h3><span>1</span> Bestiller og fakturaadresse</h3>
                  <div className="form-grid">
                    <label className="form-field"><span>Navn eller firma</span><input autoComplete="name" value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder="Navn eller firma" /></label>
                    <label className="form-field"><span>E-mail</span><input type="email" autoComplete="email" value={customerEmail} onChange={(event) => setCustomerEmail(event.target.value)} placeholder="navn@email.dk" /></label>
                    <label className="form-field"><span>Telefon</span><input type="tel" autoComplete="tel" value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} placeholder="Telefonnummer" /></label>
                    <label className="form-field wide-field"><span>Fakturaadresse</span><input autoComplete="street-address" value={customerAddress} onChange={(event) => setCustomerAddress(event.target.value)} placeholder="Vej og husnummer" /></label>
                    <label className="form-field"><span>Postnummer</span><input inputMode="numeric" autoComplete="postal-code" value={customerPostcode} onChange={(event) => setCustomerPostcode(event.target.value)} placeholder="Postnr." /></label>
                    <label className="form-field"><span>By</span><input autoComplete="address-level2" value={customerCity} onChange={(event) => setCustomerCity(event.target.value)} placeholder="By" /></label>
                    <label className="checkbox-row wide-field">
                      <input
                        type="checkbox"
                        checked={createCustomerProfile}
                        onChange={(event) => setCreateCustomerProfile(event.target.checked)}
                      />
                      <span>Opret kundeprofil og gem mine oplysninger til næste ordre</span>
                    </label>
                  </div>
                </div>
                <div className="checkout-section">
                  <h3><span>2</span> Levering</h3>
                  <div className="form-grid">
                    <label className="form-field wide-field">
                      <span>Leveringsform</span>
                      <select value={deliveryMethod} onChange={(event) => setDeliveryMethod(event.target.value)}>
                        <option>Send direkte til modtager</option>
                        <option>Send til mig</option>
                        <option>Afhentes / aftales</option>
                      </select>
                    </label>
                    {!useBillingAsDelivery && <label className="form-field"><span>{deliveryNameLabel}</span><input autoComplete="shipping name" value={recipientName} onChange={(event) => setRecipientName(event.target.value)} placeholder={deliveryNameLabel} /></label>}
                    {deliveryMethod === "Send til mig" && (
                      <label className="checkbox-row wide-field">
                        <input
                          type="checkbox"
                          checked={useCustomerAddressForDelivery}
                          onChange={(event) => setUseCustomerAddressForDelivery(event.target.checked)}
                        />
                        <span>Brug bestillers adresse som leveringsadresse</span>
                      </label>
                    )}
                    {!isPickup && !useBillingAsDelivery && <label className="form-field wide-field"><span>{deliveryAddressLabel}</span><input autoComplete="shipping street-address" value={recipientAddress} onChange={(event) => setRecipientAddress(event.target.value)} placeholder="Vej og husnummer" /></label>}
                    {!isPickup && !useBillingAsDelivery && <label className="form-field"><span>Postnummer</span><input inputMode="numeric" autoComplete="shipping postal-code" value={recipientPostcode} onChange={(event) => setRecipientPostcode(event.target.value)} placeholder="Postnr." /></label>}
                    {!isPickup && !useBillingAsDelivery && <label className="form-field"><span>By</span><input autoComplete="shipping address-level2" value={recipientCity} onChange={(event) => setRecipientCity(event.target.value)} placeholder="By" /></label>}
                    <label className="form-field wide-field"><span>{isPickup ? "Ønsket afhentningsdato" : "Ønsket leveringsdato"}</span><input type="date" min={new Date().toISOString().slice(0, 10)} value={deliveryDate} onChange={(event) => setDeliveryDate(event.target.value)} /></label>
                  </div>
                  <p className="checkout-help">
                    {isDirectDelivery
                      ? "Gaven sendes direkte til modtageren, uden prisbilag."
                      : isPickup
                        ? "Vi aftaler afhentning eller anden levering direkte med dig."
                        : "Gaven sendes til dig, så du selv kan give den videre."}
                  </p>
                  <label className="form-field wide-field"><span>Leveringsnote (valgfri)</span><textarea value={shipping} onChange={(event) => setShipping(event.target.value)} placeholder="Fx ring ikke på eller stil pakken ved døren" /></label>
                </div>
                <div className="checkout-section">
                  <h3><span>3</span> Bekræft</h3>
                  <p className="checkout-help">Tjek ordreoversigten, levering og kontaktoplysninger. Når du klikker videre, oprettes ordren og du sendes til Stripe for sikker kortbetaling.</p>
                  <div className="checkout-review-mobile">
                    <div><span>Bestiller</span><strong>{customerName || "Ikke udfyldt"}</strong></div>
                    <div><span>E-mail</span><strong>{customerEmail || "Ikke udfyldt"}</strong></div>
                    <div><span>Levering</span><strong>{deliveryMethod}</strong></div>
                    {!useBillingAsDelivery && <div><span>{deliverySummaryLabel}</span><strong>{effectiveDeliveryName || "Ikke udfyldt"}</strong></div>}
                    {!isPickup && <div><span>Adresse</span><strong>{[effectiveDeliveryAddress, effectiveDeliveryPostcode, effectiveDeliveryCity].filter(Boolean).join(", ") || "Ikke udfyldt"}</strong></div>}
                    <div><span>Total inkl. fragt</span><strong>{money(checkoutTotal)}</strong></div>
                  </div>
                </div>
                {!!checkoutErrors.length && (
                  <div className="checkout-errors" role="alert">
                    <strong>Vi mangler lidt før betaling</strong>
                    <ul>
                      {checkoutErrors.map((error) => <li key={error}>{error}</li>)}
                    </ul>
                  </div>
                )}
                <button className="btn primary" disabled={!cart.length || checkoutSubmitting} onClick={submitOrder}>
                  {checkoutSubmitting ? "Opretter sikker betaling..." : "Gå til sikker betaling"}
                </button>
              </div>
              <div className="panel order-summary-panel">
                <h2>Ordreoversigt</h2>
                <div className="order-preview">
                  <div><span>Bestiller</span><strong>{customerName || "Ikke udfyldt"}</strong></div>
                  <div><span>Kontakt</span><strong>{customerEmail || customerPhone ? [customerEmail, customerPhone].filter(Boolean).join(" · ") : "Ikke udfyldt"}</strong></div>
                  <div><span>Bestilleradresse</span><strong>{[customerAddress, customerPostcode, customerCity].filter(Boolean).join(", ") || "Ikke udfyldt"}</strong></div>
                  <div><span>Levering</span><strong>{deliveryMethod}</strong></div>
                  <div><span>{deliverySummaryLabel}</span><strong>{effectiveDeliveryName || "Ikke udfyldt"}</strong></div>
                  {!isPickup && <div><span>Leveringsadresse</span><strong>{[effectiveDeliveryAddress, effectiveDeliveryPostcode, effectiveDeliveryCity].filter(Boolean).join(", ") || "Ikke udfyldt"}</strong></div>}
                  <div><span>Ønsket dato</span><strong>{deliveryDate || "Ikke angivet"}</strong></div>
                  <div><span>Total inkl. fragt</span><strong>{money(checkoutTotal)}</strong></div>
                </div>
                <div className="checkout-note">
                  <strong>Sikker betaling</strong>
                  <span>Du betaler sikkert med kort hos Stripe. Greenplanet behandler først ordren, når betalingen er gennemført.</span>
                </div>
              </div>
            </section>
          )}

          {view === "confirmation" && lastOrder && (
            <section className="split">
              <div className="panel confirmation-panel">
                <span className="eyebrow">Bestilling sendt</span>
                <h2>Tak for din bestilling</h2>
                <p>Vi har modtaget din betaling og bestilling som {lastOrder.id}. Greenplanet pakker gaven og følger op på levering.</p>
                <div className="order-preview">
                  <div><span>Ordrenr.</span><strong>{lastOrder.id}</strong></div>
                  <div><span>Bestiller</span><strong>{lastOrder.customer.name || "Ikke udfyldt"}</strong></div>
                  <div><span>Kontakt</span><strong>{[lastOrder.customer.email, lastOrder.customer.phone].filter(Boolean).join(" · ") || "Ikke udfyldt"}</strong></div>
                  <div><span>Bestilleradresse</span><strong>{[lastOrder.customer.address, lastOrder.customer.postcode, lastOrder.customer.city].filter(Boolean).join(", ") || "Ikke udfyldt"}</strong></div>
                  <div><span>Levering</span><strong>{lastOrder.delivery.method}</strong></div>
                  <div><span>Modtager</span><strong>{lastOrder.delivery.recipientName || "Ikke udfyldt"}</strong></div>
                  <div><span>Adresse</span><strong>{[lastOrder.delivery.address, lastOrder.delivery.postcode, lastOrder.delivery.city].filter(Boolean).join(", ") || "Ikke udfyldt"}</strong></div>
                  <div><span>Total</span><strong>{money(lastOrder.total)}</strong></div>
                </div>
                <div className="actions">
                  <button className="btn primary" onClick={() => setView("home")}>Til forsiden</button>
                  <button className="btn" onClick={() => setView("products")}>Køb mere</button>
                </div>
              </div>
              <div className="panel">
                <h2>Ordrelinjer</h2>
                {lastOrder.lines.map((line) => (
                  <div className="cart-line" key={line.id}>
                    <div className="summary-row line">
                      <span>{line.title}<small>{line.items.length ? `${line.items.length} produkt${line.items.length === 1 ? "" : "er"}` : "levering"}</small></span>
                      <strong>{money(line.total)}</strong>
                    </div>
                    {line.cardText && <p className="card-note">Korttekst: {line.cardText}</p>}
                  </div>
                ))}
              </div>
            </section>
          )}

          {currentPolicy && (
            <section className="policy-page panel">
              <span className="eyebrow">{currentPolicy.eyebrow}</span>
              <h2>{currentPolicy.title}</h2>
              <p className="lead">{currentPolicy.intro}</p>
              <div className="policy-grid">
                {currentPolicy.sections.map((section) => (
                  <article className="policy-block" key={section.title}>
                    <h3>{section.title}</h3>
                    <p>{section.body}</p>
                  </article>
                ))}
              </div>
              <div className="policy-note">
                <strong>Spørgsmål?</strong>
                <span>Kontakt Greenplanet, hvis du er i tvivl om levering, returnering, personoplysninger eller en konkret ordre.</span>
              </div>
            </section>
          )}
        </div>
        <footer className="site-footer">
          <div className="footer-brand">
            <strong>{companyInfo.name}</strong>
            <p>Gaveæsker, babyprodukter, wellness og activewear fra udvalgte brands.</p>
            <p className="footer-company">
              CVR {companyInfo.cvr}<br />
              {companyInfo.address}, {companyInfo.postcode} {companyInfo.city}
            </p>
            <div className="social-icons" aria-label="Kontakt">
              <a
                className="instagram-link"
                href="https://www.instagram.com/greenplanet.dk/"
                target="_blank"
                rel="noreferrer"
                aria-label="Greenplanet på Instagram"
              >ig</a>
              <a href={`mailto:${companyInfo.email}`} aria-label={`Send e-mail til ${companyInfo.email}`}>@</a>
            </div>
            <form className="newsletter-form" onSubmit={subscribeNewsletter}>
              <span>Nyhedsbrev</span>
              <label htmlFor="newsletter-email">Få nyt om gaveæsker, produkter og små lanceringer.</label>
              <div>
                <input
                  id="newsletter-email"
                  type="email"
                  value={newsletterEmail}
                  onChange={(event) => setNewsletterEmail(event.target.value)}
                  placeholder="Din e-mail"
                />
                <button className="btn" type="submit">Tilmeld</button>
              </div>
              {newsletterStatus && <p>{newsletterStatus}</p>}
            </form>
          </div>
          <div className="footer-links">
            <div>
              <span>Shop</span>
              <Link href="/gaveaesker">Gaveæsker</Link>
              <Link href="/babygaver">Baby & barsel</Link>
              <Link href="/wellness">Velvære</Link>
              <Link href="/move">Move</Link>
              <button onClick={() => setView("builder")}>Byg selv</button>
            </div>
            <div>
              <span>Kundeservice</span>
              <Link href="/kontakt">Kontakt</Link>
              <Link href="/levering">Levering</Link>
              <Link href="/returnering">Returnering</Link>
            </div>
            <div>
              <span>Jura</span>
              <Link href="/juridisk">Juridisk overblik</Link>
              <Link href="/handelsbetingelser">Handelsbetingelser</Link>
              <Link href="/privatlivspolitik">Privatlivspolitik</Link>
              <Link href="/cookiepolitik">Cookiepolitik</Link>
              <button onClick={openCookieSettings}>Cookieindstillinger</button>
            </div>
          </div>
        </footer>
      </section>
    </main>
  );
}

const defaultPolicyPages: Record<PolicyView, PolicyPage> = {
  contact: {
    eyebrow: "Kundeservice",
    title: "Kontakt Greenplanet",
    intro: "Har du spørgsmål til produkter, gaveæsker, levering direkte til modtager eller en konkret ordre, er du altid velkommen til at kontakte Greenplanet.",
    sections: [
      { title: "Kontaktoplysninger", body: `Greenplanet, CVR ${companyInfo.cvr}, ${companyInfo.address}, ${companyInfo.postcode} ${companyInfo.city}. E-mail: ${companyInfo.email}. Vi svarer normalt inden for 1-2 hverdage.` },
      { title: "Hjælp til gavevalg", body: "Skriv gerne anledning, budget, ønsket leveringsdato og om gaven skal sendes direkte til modtager. Så hjælper vi med at finde en passende gaveæske eller et udvalg til byg-selv." },
      { title: "Ordre og ændringer", body: "Kontakt os hurtigst muligt, hvis du vil ændre en bestilling, leveringsadresse, korttekst eller ønsket leveringsdato. Når en gave er pakket eller afsendt, kan ændringer være begrænsede." },
      { title: "Svar på reklamationer", body: "Ved fejl, skade eller mangler skal du sende ordrenummer, en kort beskrivelse og gerne billeder. Så vurderer vi sagen og vender tilbage med en løsning." }
    ]
  },
  delivery: {
    eyebrow: "Kundeservice",
    title: "Levering",
    intro: "Greenplanet kan sende gaveæsker direkte til modtager eller til dig, hvis du selv vil overrække gaven.",
    sections: [
      { title: "Levering til modtager", body: "Ved checkout kan du vælge modtagers navn, adresse, ønsket leveringsdato og en leveringsnote. Vi sender uden prisbilag, når gaven sendes direkte." },
      { title: "Leveringstid", body: "Lagervarer pakkes som udgangspunkt inden for 1-3 hverdage efter ordrebekræftelse. Den forventede leveringsdato fremgår af den bekræftelse, du modtager fra Greenplanet." },
      { title: "Fragt og levering", body: "Fragtprisen vises i checkout, før du går til betaling. Levering koster 49 kr., mens afhentning eller særskilt aftalt levering vises som 0 kr. i checkout." },
      { title: "Forsinkelse eller fejl", body: "Hvis pakken bliver forsinket eller beskadiget under levering, hjælper vi med at finde en løsning. Kontakt os med ordrenummer og gerne billeder ved transportskade." }
    ]
  },
  returns: {
    eyebrow: "Kundeservice",
    title: "Returnering og fortrydelse",
    intro: "Vi vil gerne gøre returnering enkel og fair. Kontakt os altid først, så vi kan registrere returneringen og hjælpe med den rigtige løsning.",
    sections: [
      { title: "Fortrydelsesret", body: "Private kunder har som udgangspunkt 14 dages fortrydelsesret ved køb online. Fristen regnes normalt fra den dag, du eller den valgte modtager får varen i fysisk besiddelse." },
      { title: "Sådan returnerer du", body: "Send en mail med ordrenummer, navn og hvilke varer du ønsker at returnere. Varen skal returneres forsvarligt pakket, ubrugt og i væsentligt samme stand som ved modtagelsen." },
      { title: "Returfragt", body: "Du betaler som udgangspunkt selv returfragten, medmindre returneringen skyldes en fejl fra Greenplanet eller andet er aftalt skriftligt." },
      { title: "Undtagelser", body: "Forseglede pleje- og hygiejneprodukter kan miste fortrydelsesretten, hvis forseglingen brydes. Personlige korttekster, specialpakkede gaveæsker og varer tilpasset efter dine specifikke ønsker kan være undtaget fra fortrydelsesretten." },
      { title: "Tilbagebetaling", body: "Når vi har modtaget og kontrolleret returneringen, tilbagebetaler vi beløbet til samme betalingsmiddel, som blev brugt ved købet, medmindre andet er aftalt." }
    ]
  },
  legal: {
    eyebrow: "Jura",
    title: "Juridisk overblik",
    intro: "Her finder du Greenplanets virksomhedsoplysninger, handelsbetingelser, privatlivspolitik og cookiepolitik samlet ét sted.",
    sections: [
      { title: "Virksomhedsoplysninger", body: `${companyInfo.name}, CVR ${companyInfo.cvr}, ${companyInfo.address}, ${companyInfo.postcode} ${companyInfo.city}, e-mail ${companyInfo.email}.` },
      { title: "Handelsbetingelser", body: "Handelsbetingelserne gælder for køb og bestillinger hos Greenplanet. De beskriver blandt andet ordreproces, betaling, levering, fortrydelsesret, reklamation og klageadgang." },
      { title: "Privatlivspolitik", body: "Privatlivspolitikken beskriver, hvordan Greenplanet behandler kunders og modtageres personoplysninger i forbindelse med bestilling, levering, kundeservice og bogføring." },
      { title: "Cookiepolitik", body: "Cookiepolitikken beskriver brugen af nødvendige cookies og eventuelle cookies til statistik eller marketing, hvis sådanne teknologier aktiveres på webshoppen." }
    ]
  },
  terms: {
    eyebrow: "Jura",
    title: "Handelsbetingelser",
    intro: "Disse handelsbetingelser gælder for køb og bestillinger hos Greenplanet. Teksterne er skrevet til lancering og bør løbende opdateres, hvis sortiment, leveringsform eller betalingsflow ændres.",
    sections: [
      { title: "Virksomhed", body: `${companyInfo.name}, CVR ${companyInfo.cvr}, ${companyInfo.address}, ${companyInfo.postcode} ${companyInfo.city}, e-mail ${companyInfo.email}.` },
      { title: "Bestilling og aftale", body: "Når du gennemfører betaling i checkout, modtager Greenplanet dine ordreoplysninger og den samlede pris inkl. fragt. Aftalen er bindende, når betalingen er gennemført, og du har modtaget en ordrebekræftelse." },
      { title: "Priser og betaling", body: "Alle priser vises i danske kroner. Fragt vises i checkout, før du går til betaling. Betaling gennemføres sikkert via Stripe, og ordren behandles, når betalingen er registreret." },
      { title: "Produkter og gaveæsker", body: "Greenplanet sælger gaveæsker og udvalgte produkter til baby, barsel og personlig pleje. Indhold, farver og emballage kan variere en smule afhængigt af lagerstatus. Hvis et produkt ikke kan leveres, kontakter vi dig med forslag til erstatning eller ændring af ordren." },
      { title: "Levering", body: "Gaver kan sendes direkte til modtager eller til bestiller. Ved direkte gavelevering sendes pakken uden prisbilag, når det er muligt. Levering koster 49 kr., medmindre afhentning eller anden løsning er aftalt. Ønsket leveringsdato er et ønske og ikke en garanti, medmindre det er særskilt bekræftet." },
      { title: "Fortrydelsesret", body: "Som forbruger har du som udgangspunkt 14 dages fortrydelsesret ved køb online. Fristen regnes normalt fra den dag, du eller en valgt modtager får varen i fysisk besiddelse. Du skal give Greenplanet besked inden fristens udløb, hvis du vil fortryde købet." },
      { title: "Returnering", body: "Ved fortrydelse skal varen returneres uden unødig forsinkelse og senest 14 dage efter, at du har givet besked om fortrydelse. Varen skal returneres forsvarligt pakket og i væsentligt samme stand. Du betaler selv returfragten, medmindre andet er aftalt." },
      { title: "Undtagelser", body: "Forseglede pleje- og hygiejneprodukter kan miste fortrydelsesretten, hvis forseglingen er brudt. Personlige korttekster, specialpakkede gaveæsker eller varer, der er fremstillet eller tilpasset efter dine specifikke ønsker, kan være undtaget fra fortrydelsesretten." },
      { title: "Reklamation", body: "Købelovens regler om mangler gælder. Kontakt Greenplanet hurtigst muligt, hvis en vare er beskadiget, forkert eller mangelfuld. Send ordrenummer, beskrivelse og gerne billeder, så vi kan vurdere sagen og finde en løsning." },
      { title: "Klageadgang", body: "Hvis vi ikke finder en løsning, kan du klage til Nævnenes Hus, Toldboden 2, 8800 Viborg, via naevneneshus.dk. EU-Kommissionens online klageportal kan også anvendes ved køb på tværs af EU." }
    ]
  },
  privacy: {
    eyebrow: "Jura",
    title: "Privatlivspolitik",
    intro: "Vi behandler personoplysninger for at kunne håndtere bestillinger, levering, kundeservice og drift af webshoppen.",
    sections: [
      { title: "Dataansvarlig", body: `${companyInfo.name}, CVR ${companyInfo.cvr}, ${companyInfo.address}, ${companyInfo.postcode} ${companyInfo.city}, e-mail ${companyInfo.email}, er dataansvarlig for behandlingen af personoplysninger på webshoppen.` },
      { title: "Hvilke oplysninger vi behandler", body: "Vi kan behandle navn, e-mail, telefonnummer, fakturaadresse, leveringsadresse, modtagernavn, korttekst, ordreindhold, betalingsstatus, eventuelle leveringsnoter og tekniske oplysninger om brug af webshoppen, fx sidevisninger og kurvaktivitet, hvis du giver samtykke til statistik." },
      { title: "Formål og grundlag", body: "Oplysninger bruges til at behandle bestillinger, pakke og levere gaver, sende ordrebekræftelser, yde kundeservice, håndtere reklamationer, opfylde bogførings- og dokumentationskrav og forbedre webshoppen. Behandlingen sker blandt andet for at kunne opfylde en aftale, overholde retlige forpligtelser, varetage Greenplanets legitime interesse i drift og kundeservice og, for statistik, på baggrund af samtykke." },
      { title: "Statistik og kurvaktivitet", body: "Hvis du accepterer statistikcookies, kan Greenplanet registrere anonym besøgsaktivitet, hvilke sider der ses, og om der ligger varer i kurven. Hvis du selv indtaster kontaktoplysninger i checkout, kan disse blive vist i admin sammen med kurven for at forstå ordreflowet. Oplysningerne bruges ikke til automatisk markedsføring uden relevant grundlag." },
      { title: "Modtageroplysninger", body: "Hvis du sender en gave direkte til en anden person, behandler vi modtagerens navn, adresse og eventuelle leveringsnoter for at kunne levere gaven. Skriv ikke følsomme oplysninger i korttekst eller leveringsnote." },
      { title: "Deling", body: "Nødvendige oplysninger kan deles med fragtleverandører, betalingsudbydere, regnskabssystemer, hostingudbydere og tekniske leverandører, der hjælper med drift af webshoppen. Leverandører må kun behandle oplysninger efter aftale og til de relevante formål." },
      { title: "Opbevaring", body: "Oplysninger opbevares kun så længe det er nødvendigt for formålet eller påkrævet efter lovgivning. Regnskabsoplysninger opbevares som udgangspunkt i 5 år efter bogføringsreglerne." },
      { title: "Dine rettigheder", body: "Du kan kontakte Greenplanet for at anmode om indsigt, rettelse, sletning, begrænsning, dataportabilitet eller indsigelse, når betingelserne for det er opfyldt. Du kan også klage til Datatilsynet via datatilsynet.dk." }
    ]
  },
  cookies: {
    eyebrow: "Jura",
    title: "Cookiepolitik",
    intro: "Cookiepolitikken beskriver, hvordan Greenplanet kan bruge cookies og lignende teknologier på webshoppen.",
    sections: [
      { title: "Hvad er cookies?", body: "Cookies er små tekstfiler, der gemmes på din enhed, når du besøger en hjemmeside. De kan bruges til at få siden til at fungere, huske valg eller måle brug af siden." },
      { title: "Nødvendige cookies", body: "Greenplanet kan bruge nødvendige cookies og lokal lagring til grundlæggende funktioner som kurv, checkout, sikkerhed og teknisk drift. Disse er nødvendige for, at webshoppen kan fungere." },
      { title: "Statistik og analyse", body: "Greenplanet bruger kun Google Analytics og intern besøgs-/kurvstatistik, hvis du accepterer statistik. Statistik bruges til at forstå besøg, populære produkter, kurve, checkout-flow og tekniske fejl." },
      { title: "Forladte kurve", body: "Hvis du accepterer statistik, kan vi gemme anonym session og kurvindhold for at se aktive og forladte kurve i admin. Hvis du indtaster kontaktoplysninger i checkout, kan de blive gemt sammen med kurvaktiviteten, men bruges ikke til automatisk markedsføring uden relevant grundlag." },
      { title: "Marketing", body: "Marketingcookies bruges kun, hvis Greenplanet senere tilføjer annoncering, tracking eller sociale medier-integrationer, og kun efter relevant samtykke." },
      { title: "Ændring af samtykke", body: "Du skal kunne ændre eller trække dit samtykke tilbage igen, hvis der bruges samtykkekrævende cookies. Nødvendige cookies kan normalt ikke fravælges, fordi de får siden til at fungere." }
    ]
  }
};
