"use client";

import { useEffect, useMemo, useState } from "react";
import { hasAnalyticsConsent } from "@/app/AnalyticsConsent";
import { analyticsItem, ecommercePayload } from "@/lib/analytics";
import type { Product, ProductVariant } from "@/lib/data";
import { canAddProduct, isProductAvailable, publicVariants } from "@/lib/catalogRules";
import { money } from "@/lib/money";
import { alreadyInCartLabel, exceedsCartStock } from "@/lib/cartStock";
import { useProductSelection } from "./ProductSelection";

const cartStorageKey = "greenplanet-cart";

type CartLine = {
  id: string;
  title: string;
  note: string;
  cardText: string;
  items: Array<Product & { selectedVariant?: ProductVariant }>;
  total: number;
  source: { type: "product"; selectedIds: string[]; selectedVariants: Record<string, string> };
};

function readCart(): CartLine[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(cartStorageKey) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function variantColor(variant?: ProductVariant | null) {
  if (!variant) return null;
  const title = variant.title.toLowerCase();
  if (title.includes("beige")) return "#d8c4a6";
  if (title.includes("sea blue") || title.includes("havblå")) return "#8fb8c9";
  if (title.includes("forest green") || title.includes("skovgrøn")) return "#2f5a3d";
  return "#dfeade";
}

export function AddToCartButton({ product }: { product: Product }) {
  const variants = useMemo(() => publicVariants(product.variants), [product]);
  const { variantId, setVariantId, setImage } = useProductSelection();
  const selectedVariant = variants.find((variant) => variant.id === variantId) || null;
  const variantLabel = product.category === "Move" ? "størrelse" : "variant";
  const availablePrices = variants.filter((variant) => variant.stock > 0).map((variant) => variant.price);
  const displayedPrice = selectedVariant?.price ?? (availablePrices.length ? Math.min(...availablePrices) : product.price);
  const isStartingPrice = !selectedVariant && availablePrices.some((price) => price !== displayedPrice);
  const [storedCart, setStoredCart] = useState<CartLine[]>([]);
  const item: Product & { selectedVariant?: ProductVariant } = selectedVariant
    ? { ...product, price: selectedVariant.price, stock: selectedVariant.stock, sku: selectedVariant.sku, image: selectedVariant.image || product.image, selectedVariant }
    : product;
  const stockConflict = canAddProduct(product, selectedVariant?.id) && exceedsCartStock(storedCart, [item]);

  useEffect(() => {
    const sync = () => setStoredCart(readCart());
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  useEffect(() => {
    if (hasAnalyticsConsent() && window.gtag) window.gtag("event", "view_item", ecommercePayload(product.price, [analyticsItem({ id: product.id, title: product.title, brand: product.brand, price: product.price })]));
  }, [product]);

  function addToCart() {
    if (!canAddProduct(product, selectedVariant?.id)) return;

    const cart = readCart();
    if (exceedsCartStock(cart, [item])) {
      setStoredCart(cart);
      return;
    }
    const title = selectedVariant ? `${product.title} · ${selectedVariant.title}` : product.title;

    cart.push({
      id: `cart-${Date.now()}-${product.id}${selectedVariant ? `-${selectedVariant.id}` : ""}`,
      title,
      note: product.brand,
      cardText: "",
      items: [item],
      total: item.price,
      source: {
        type: "product",
        selectedIds: [product.id],
        selectedVariants: selectedVariant ? { [product.id]: selectedVariant.id } : {}
      }
    });

    window.localStorage.setItem(cartStorageKey, JSON.stringify(cart));
    if (hasAnalyticsConsent() && window.gtag) window.gtag("event", "add_to_cart", ecommercePayload(item.price, [analyticsItem({ id: item.id, title: item.title, brand: item.brand, price: item.price, variant: item.selectedVariant?.title })]));
    window.location.href = "/#orders";
  }

  return (
    <>
      <div className="detail-price" aria-live="polite">{isStartingPrice && "Fra "}{money(displayedPrice)}</div>
      {variants.length > 0 && (
        <div className="variant-picker">
          <span id="product-variant-label">Vælg {variantLabel}</span>
          <div className="variant-options" role="group" aria-labelledby="product-variant-label">
            {variants.map((variant) => (
              <button
                className={`variant-option ${selectedVariant?.id === variant.id ? "active" : ""}`}
                key={variant.id}
                onClick={() => { setVariantId(variant.id); setImage(null); }}
                disabled={variant.stock <= 0}
                type="button"
                aria-pressed={selectedVariant?.id === variant.id}
                style={{ ["--variant-color" as string]: variantColor(variant) || "#dfeade" }}
              >
                {product.category !== "Move" && <span className="variant-swatch" />}
                <strong>{variant.title}</strong>
                <em>{money(variant.price)} · {variant.stock > 0 ? `${variant.stock} på lager` : "Ikke på lager"}</em>
              </button>
            ))}
          </div>
        </div>
      )}
      <button className="btn primary" type="button" disabled={!canAddProduct(product, selectedVariant?.id) || stockConflict} onClick={addToCart}>
        {!isProductAvailable(product) ? "Udsolgt" : variants.length > 0 && !selectedVariant ? `Vælg ${variantLabel} først` : stockConflict ? alreadyInCartLabel : "Læg i kurv"}
      </button>
      {stockConflict && <p role="status">Det tilgængelige antal er allerede i kurven. Fjern en vare fra kurven, eller vælg en anden variant.</p>}
    </>
  );
}
