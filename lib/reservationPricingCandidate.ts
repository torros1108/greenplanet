// Candidate-only extraction of v44 checkout pricing; no route imports this module.
// The actual v44 pricing body is preserved verbatim after supplied catalog reads.
import {giftboxPackagingPrice, roundMoney, shippingPrice, type CheckoutProduct, type CheckoutVariant} from "./checkoutPricing.ts";
import {canAddProduct, publicVariants} from "./catalogRules.ts";
type LineSource = {
  type?: "giftbox" | "custom" | "product";
  giftboxId?: string;
  selectedVariants?: Record<string, string>;
};

type OrderLineInput = {
  title: string;
  note?: string;
  cardText?: string;
  total: number;
  items: Array<{
    id: string;
    title: string;
    brand: string;
    price: number;
    sku?: string;
    selectedVariant?: CheckoutVariant;
  }>;
  source?: LineSource;
};

export type OrderInput = {
  lines: OrderLineInput[];
  total: number;
  customer: {
    name?: string;
    email?: string;
    phone?: string;
    address?: string;
    postcode?: string;
    city?: string;
    createProfile?: boolean;
  };
  delivery: {
    method?: string;
    recipientName?: string;
    address?: string;
    postcode?: string;
    city?: string;
    requestedDate?: string;
    note?: string;
  };
};

export type GiftboxRow = {
  legacy_id: string | null;
  title: string;
  box_price: number;
};

export type GiftboxLinkRow = {
  giftboxes: { legacy_id: string | null } | null;
  products: { legacy_id: string | null } | null;
};

type CanonicalLine = OrderLineInput & {
  total: number;
};

export class CheckoutError extends Error {}


export type Catalog = { products: CheckoutProduct[]; giftboxes: GiftboxRow[]; giftboxLinks: GiftboxLinkRow[] };
function clean(value: unknown) {
  return String(value || "").trim();
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function validateOrder(payload: OrderInput) {
  const errors: string[] = [];
  const deliveryMethod = clean(payload.delivery?.method);
  const isPickup = deliveryMethod === "Afhentes / aftales";

  if (!payload.lines?.length) errors.push("Kurven er tom");
  if (!clean(payload.customer?.name)) errors.push("Bestillers navn mangler");
  if (!isValidEmail(clean(payload.customer?.email))) errors.push("Gyldig e-mail mangler");
  if (!clean(payload.customer?.phone)) errors.push("Telefonnummer mangler");
  if (!clean(payload.customer?.address)) errors.push("Bestillers adresse mangler");
  if (!clean(payload.customer?.postcode)) errors.push("Bestillers postnummer mangler");
  if (!clean(payload.customer?.city)) errors.push("Bestillers by mangler");

  if (!isPickup) {
    if (!clean(payload.delivery?.recipientName)) errors.push("Modtager mangler");
    if (!clean(payload.delivery?.address)) errors.push("Leveringsadresse mangler");
    if (!clean(payload.delivery?.postcode)) errors.push("Leveringspostnummer mangler");
    if (!clean(payload.delivery?.city)) errors.push("Leveringsby mangler");
  } else if (!clean(payload.delivery?.recipientName)) {
    errors.push("Kontaktperson til afhentning mangler");
  }

  return errors;
}

function liveVariants(product: CheckoutProduct) {
  return publicVariants(product.variants);
}

export function priceOrder(payload: OrderInput,catalog: Catalog): OrderInput {
  if (payload.lines.length > 20) throw new CheckoutError("Kurven indeholder for mange linjer");

  const { products, giftboxes, giftboxLinks } = catalog;
  const productMap = new Map(products.filter((product) => product.legacy_id).map((product) => [product.legacy_id!, product]));
  const giftboxMap = new Map(giftboxes.filter((giftbox) => giftbox.legacy_id).map((giftbox) => [giftbox.legacy_id!, giftbox]));
  const giftboxProductIds = giftboxLinks.reduce<Map<string, string[]>>((groups, link) => {
    const giftboxId = link.giftboxes?.legacy_id;
    const productId = link.products?.legacy_id;
    if (!giftboxId || !productId) return groups;
    groups.set(giftboxId, [...(groups.get(giftboxId) || []), productId]);
    return groups;
  }, new Map());
  const requestedStock = new Map<string, number>();
  const pricedLines: CanonicalLine[] = [];
  let itemCount = 0;

  for (const line of payload.lines) {
    if (!line.items?.length) continue;
    itemCount += line.items.length;
    if (itemCount > 100) throw new CheckoutError("Kurven indeholder for mange produkter");

    const sourceType = line.source?.type;
    if (!sourceType || !["giftbox", "custom", "product"].includes(sourceType)) {
      throw new CheckoutError("Kurven indeholder en ugyldig varelinje");
    }

    const canonicalItems = line.items.map((item) => {
      const product = productMap.get(clean(item.id));
      if (!product) throw new CheckoutError("Et produkt i kurven er ikke længere tilgængeligt");

      const variants = liveVariants(product);
      const requestedVariantId = clean(item.selectedVariant?.id || line.source?.selectedVariants?.[item.id]);
      const variant = requestedVariantId ? variants.find((candidate) => candidate.id === requestedVariantId) : undefined;
      if (requestedVariantId && !variant) throw new CheckoutError(`${product.title}: Varianten er ikke længere tilgængelig`);
      if (product.variants?.length && !variant) {
        throw new CheckoutError(`${product.title}: Vælg en variant før betaling`);
      }
      if (!canAddProduct(product, variant?.id)) throw new CheckoutError(`${product.title}: Ikke på lager`);

      const stockKey = `${product.legacy_id}::${variant?.id || ""}`;
      requestedStock.set(stockKey, (requestedStock.get(stockKey) || 0) + 1);

      return {
        id: product.legacy_id!,
        title: product.title,
        brand: product.brand,
        price: roundMoney(Number(variant?.price ?? product.price)),
        sku: variant?.sku || product.sku || "",
        ...(variant ? { selectedVariant: { ...variant, price: roundMoney(Number(variant.price)) } } : {})
      };
    });

    let packagingPrice = 0;
    let title = canonicalItems.length === 1 ? canonicalItems[0].title : "Byg-selv gaveæske";
    if (sourceType === "custom") packagingPrice = giftboxPackagingPrice;
    if (sourceType === "giftbox") {
      const giftbox = giftboxMap.get(clean(line.source?.giftboxId));
      if (!giftbox) throw new CheckoutError("Gaveæsken er ikke længere tilgængelig");
      const expectedIds = [...(giftboxProductIds.get(giftbox.legacy_id!) || [])].sort();
      const requestedIds = canonicalItems.map((item) => item.id).sort();
      const hasDuplicates = new Set(requestedIds).size !== requestedIds.length;
      if (hasDuplicates || expectedIds.length !== requestedIds.length || expectedIds.some((id, index) => id !== requestedIds[index])) {
        throw new CheckoutError("Gaveæskens indhold er ændret. Genindlæs siden og prøv igen.");
      }
      packagingPrice = roundMoney(Number(giftbox.box_price));
      title = giftbox.title;
    }

    pricedLines.push({
      title,
      note: clean(line.note).slice(0, 1000),
      cardText: clean(line.cardText).slice(0, 1000),
      items: canonicalItems,
      source: line.source,
      total: roundMoney(canonicalItems.reduce((sum, item) => sum + item.price, 0) + packagingPrice)
    });
  }

  if (!pricedLines.length) throw new CheckoutError("Kurven er tom");

  for (const [key, quantity] of requestedStock) {
    const [productId, variantId] = key.split("::");
    const product = productMap.get(productId);
    const variant = variantId ? liveVariants(product!).find((candidate) => candidate.id === variantId) : undefined;
    const available = Number(variant?.stock ?? product?.stock ?? 0);
    if (available < quantity) throw new CheckoutError(`${product?.title || "Produkt"}: Der er kun ${available} på lager`);
  }

  const freight = shippingPrice(payload.delivery?.method);
  if (freight > 0) {
    pricedLines.push({ title: "Fragt", note: clean(payload.delivery?.method), cardText: "", items: [], total: freight });
  }

  return {
    ...payload,
    lines: pricedLines,
    total: roundMoney(pricedLines.reduce((sum, line) => sum + line.total, 0))
  };
}

export function orderBody(orderNumber: string, payload: OrderInput, includeCustomerProfile = true) {
  return {
    order_number: orderNumber,
    total: payload.total,
    customer_name: payload.customer?.name || "",
    customer_email: payload.customer?.email || "",
    customer_phone: payload.customer?.phone || "",
    customer_address: payload.customer?.address || "",
    customer_postcode: payload.customer?.postcode || "",
    customer_city: payload.customer?.city || "",
    ...(includeCustomerProfile ? { create_customer_profile: !!payload.customer?.createProfile } : {}),
    delivery_method: payload.delivery?.method || "",
    recipient_name: payload.delivery?.recipientName || "",
    delivery_address: payload.delivery?.address || "",
    delivery_postcode: payload.delivery?.postcode || "",
    delivery_city: payload.delivery?.city || "",
    requested_delivery_date: payload.delivery?.requestedDate || "",
    delivery_note: payload.delivery?.note || ""
  };
}

