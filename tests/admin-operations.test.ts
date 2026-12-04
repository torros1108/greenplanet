import { test } from "node:test";
import assert from "node:assert/strict";
import { availableOrderTransitions, canCreatePaymentLink, canUpdateOrderStatus, getOrderMetrics, paidOrderTotal, parseInventoryNumber } from "../lib/adminOperations.ts";

test("payment and fulfillment have a controlled administrative workflow", () => {
  assert.deepEqual(availableOrderTransitions("paid"), ["packed"]);
  assert.equal(canUpdateOrderStatus("packed", "sent"), true);
  assert.equal(canUpdateOrderStatus("new", "paid"), false);
  assert.equal(canUpdateOrderStatus("sent", "cancelled"), false);
  assert.equal(canCreatePaymentLink("confirmed"), true);
  assert.equal(canCreatePaymentLink("paid"), false);
  assert.equal(canCreatePaymentLink("cancelled"), false);
});

test("revenue counts only registered paid orders with accurate cents", () => {
  const orders = [
    { status: "paid", total: "99.95", created_at: "2026-12-03T00:00:00Z" },
    { status: "packed", total: 20.05, created_at: "2026-12-03T00:00:00Z" },
    { status: "sent", total: 10, created_at: "2026-11-01T00:00:00Z" },
    { status: "new", total: 900, created_at: "2026-12-03T00:00:00Z" },
    { status: "cancelled", total: 1000, created_at: "2026-12-03T00:00:00Z" }
  ];
  assert.equal(paidOrderTotal(orders), 130);
  assert.deepEqual(getOrderMetrics(orders, 7, Date.parse("2026-12-04T00:00:00Z")), { orderCount: 4, paidCount: 2, revenue: 120, average: 60 });
});

test("inventory accepts valid Danish decimals and rejects incomplete or invalid entries", () => {
  assert.equal(parseInventoryNumber("199,95"), 199.95);
  assert.equal(parseInventoryNumber("0", true), 0);
  assert.equal(parseInventoryNumber(25, true), 25);
  for (const value of ["", " ", "-2", "0.001", "5e3", NaN, Infinity, null, false]) assert.equal(parseInventoryNumber(value), null);
  assert.equal(parseInventoryNumber("1,5", true), null);
  assert.equal(parseInventoryNumber(2.1, true), null);
});
