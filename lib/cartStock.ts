/** Client-side stock guard only. The checkout must still validate current inventory on the server. */
type CartInventoryItem = {
  id: string;
  stock: number;
  selectedVariant?: { id: string; stock: number } | null;
};

function key(id: string, variantId?: string | null) {
  return JSON.stringify([id, variantId || null]);
}

/**
 * Count all units in the cart, including products inside preset and custom giftboxes.
 * The current catalog candidate provides the stock ceiling, never historic cart prices/stock.
 * A line being edited is replaced, so exclude only that specific existing line.
 */
export function exceedsCartStock(cart: unknown, additions: ReadonlyArray<CartInventoryItem>, excludeLineId?: string | null): boolean {
  const counts = new Map<string, number>();
  for (const line of Array.isArray(cart) ? cart : []) {
    if (!line || typeof line !== "object" || (excludeLineId && line.id === excludeLineId) || !Array.isArray(line.items)) continue;
    for (const item of line.items) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
      const itemKey = key(item.id, typeof item.selectedVariant?.id === "string" ? item.selectedVariant.id : null);
      counts.set(itemKey, (counts.get(itemKey) || 0) + 1);
    }
  }
  for (const item of additions) {
    const itemKey = key(item.id, item.selectedVariant?.id);
    const requested = (counts.get(itemKey) || 0) + 1;
    const available = Number(item.selectedVariant?.stock ?? item.stock);
    if (!Number.isFinite(available) || requested > available) return true;
    counts.set(itemKey, requested);
  }
  return false;
}

export const alreadyInCartLabel = "Lagerantal allerede i kurven";
