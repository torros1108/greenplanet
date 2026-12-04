/** Shared administrative workflow rules. Stripe owns the paid transition. */
export const orderStatuses = ["new", "confirmed", "paid", "packed", "sent", "cancelled"] as const;
export type OrderStatus = typeof orderStatuses[number];

export function isPaidOrder(status: string) {
  return status === "paid" || status === "packed" || status === "sent";
}

export function canCreatePaymentLink(status: string) {
  return status === "new" || status === "confirmed";
}

export function availableOrderTransitions(status: string): OrderStatus[] {
  switch (status) {
    case "new": return ["confirmed", "cancelled"];
    case "confirmed": return ["cancelled"];
    case "paid": return ["packed"];
    case "packed": return ["paid", "sent"];
    default: return [];
  }
}

export function canUpdateOrderStatus(from: string, to: string) {
  return availableOrderTransitions(from).some((status) => status === to);
}

export function paidOrderTotal(orders: { status: string; total: number | string }[]) {
  return orders.reduce((sum, order) => isPaidOrder(order.status) ? sum + Math.round((Number(order.total) || 0) * 100) : sum, 0) / 100;
}

export function getOrderMetrics(orders: { status: string; total: number | string; created_at: string }[], days: number, now = Date.now()) {
  const period = orders.filter((order) => !days || (Date.parse(order.created_at) >= now - days * 86400000 && Date.parse(order.created_at) <= now));
  const paid = period.filter((order) => isPaidOrder(order.status));
  return { orderCount: period.length, paidCount: paid.length, revenue: paidOrderTotal(paid), average: paid.length ? Math.round(paidOrderTotal(paid) * 100 / paid.length) / 100 : 0 };
}

export function parseInventoryNumber(value: unknown, isStock = false): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && !/^\d+(?:[.,]\d{1,2})?$/.test(value.trim())) return null;
  const number = typeof value === "string" ? Number(value.trim().replace(",", ".")) : value;
  if (!Number.isFinite(number) || number < 0) return null;
  if (isStock) return Number.isInteger(number) && number <= 2147483647 ? number : null;
  return number <= 99999999.99 && Math.abs(number * 100 - Math.round(number * 100)) < 0.00001 ? Math.round(number * 100) / 100 : null;
}
