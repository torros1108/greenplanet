import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { matchesGiftboxContents, roundMoney, shippingPrice } from "../lib/checkoutPricing.ts";
import { analyticsItem, ecommercePayload } from "../lib/analytics.ts";
import { createNewsletterToken, verifyNewsletterToken } from "../lib/newsletterToken.ts";
import { orderMailIdempotencyKey } from "../lib/mailIdempotency.ts";
import { isPaidCheckoutEvent } from "../lib/stripeEvents.ts";
import { verifyStripeSignature } from "../lib/stripeSignature.ts";
import { canAddProduct, isProductAvailable, publicVariants } from "../lib/catalogRules.ts";
import { money } from "../lib/money.ts";
import { exceedsCartStock } from "../lib/cartStock.ts";

test("storefront and checkout share live variant and stock rules", () => {
  const variants = [
    { id: "live", stock: 1, status: "live" },
    { id: "sold-out", stock: 0, status: "live" },
    { id: "draft", stock: 10, status: "draft" },
    { id: "archived", stock: 10, status: "archived" },
    { id: "legacy", stock: 1 }
  ];
  assert.deepEqual(publicVariants(variants).map((variant) => variant.id), ["live", "sold-out", "legacy"]);
  const product = { stock: 100, variants };
  assert.equal(canAddProduct(product), false);
  assert.equal(canAddProduct(product, "live"), true);
  assert.equal(canAddProduct(product, "legacy"), true);
  for (const id of ["sold-out", "draft", "archived", "unknown"]) assert.equal(canAddProduct(product, id), false);
  assert.equal(isProductAvailable(product), true);
  assert.equal(isProductAvailable({ stock: 100, variants: variants.slice(2, 4) }), false);
  assert.equal(canAddProduct({ stock: 100, variants: variants.slice(2, 4) }), false);
  assert.equal(isProductAvailable({ stock: 100, variants: [variants[1]] }), false);
  assert.equal(canAddProduct({ stock: 0 }), false);
  assert.equal(canAddProduct({ stock: 1 }), true);
  assert.equal(canAddProduct({ stock: 1 }, "unknown"), false);
});

test("all price displays preserve Danish ore amounts", () => {
  assert.equal(money(149.95), "149,95 kr.");
  assert.equal(money("536.75"), "536,75 kr.");
  assert.equal(money(49), "49,00 kr.");
  assert.equal(money(0), "0,00 kr.");
  assert.equal(money(536.75 + 148.33 + 49), "734,08 kr.");
});

test("product detail cart lines include the checkout source", async () => {
  const source = await readFile(new URL("../app/products/[id]/AddToCartButton.tsx", import.meta.url), "utf8");
  assert.match(source, /source:\s*\{\s*type:\s*"product"/);
  assert.match(source, /if \(!canAddProduct\(product, selectedVariant\?\.id\)\) return/);
});

test("Stripe accepts any matching v1 signature inside the time window", () => {
  const payload = JSON.stringify({ id: "evt_test" });
  const secret = "whsec_test";
  const timestamp = 1_800_000_000;
  const valid = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");

  assert.equal(
    verifyStripeSignature(payload, `t=${timestamp},v1=${"0".repeat(64)},v1=${valid}`, secret, timestamp + 60),
    true
  );
});

test("Stripe rejects signatures outside the five minute time window", () => {
  const payload = "{}";
  const secret = "whsec_test";
  const timestamp = 1_800_000_000;
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");

  assert.equal(verifyStripeSignature(payload, `t=${timestamp},v1=${signature}`, secret, timestamp + 301), false);
});

test("checkout pricing uses fixed delivery and stable currency rounding", () => {
  assert.equal(shippingPrice("Send direkte til modtager"), 49);
  assert.equal(shippingPrice("Afhentes / aftales"), 0);
  assert.equal(roundMoney(536.75 + 148.33 + 49), 734.08);
});

test("delayed Stripe payments are processed only after successful payment", () => {
  assert.equal(isPaidCheckoutEvent("checkout.session.completed", "unpaid"), false);
  assert.equal(isPaidCheckoutEvent("checkout.session.completed", "paid"), true);
  assert.equal(isPaidCheckoutEvent("checkout.session.async_payment_succeeded", "paid"), true);
  assert.equal(isPaidCheckoutEvent("checkout.session.async_payment_failed", "unpaid"), false);
});

test("order email idempotency keys are stable and unique per mail type", () => {
  const orderId = "0c70bc31-87de-4b0a-b31d-9d8d0447ffad";
  assert.equal(
    orderMailIdempotencyKey(orderId, "order-confirmation"),
    orderMailIdempotencyKey(orderId, "order-confirmation")
  );
  assert.notEqual(
    orderMailIdempotencyKey(orderId, "order-confirmation"),
    orderMailIdempotencyKey(orderId, "admin-order-notification")
  );
});

test("legacy order endpoint cannot create an order", async () => {
  const source = await readFile(new URL("../app/api/orders/route.ts", import.meta.url), "utf8");
  assert.match(source, /status:\s*410/);
  assert.doesNotMatch(source, /SUPABASE_SERVICE_ROLE_KEY|payload\.total|order_lines/);
});

test("preset giftboxes require the exact unique product set", () => {
  assert.equal(matchesGiftboxContents(["p1", "p2"], ["p2", "p1"]), true);
  assert.equal(matchesGiftboxContents(["p1", "p2"], ["p1", "p1"]), false);
  assert.equal(matchesGiftboxContents(["p1", "p2"], ["p1", "p3"]), false);
});

test("newsletter tokens are signed, scoped and expire", () => {
  process.env.NEWSLETTER_TOKEN_SECRET = "test-newsletter-secret";
  const now = 1_800_000_000_000;
  const token = createNewsletterToken("kunde@example.com", "confirm", now + 60_000);
  assert.equal(verifyNewsletterToken(token, "confirm", now)?.email, "kunde@example.com");
  assert.equal(verifyNewsletterToken(token, "unsubscribe", now), null);
  assert.equal(verifyNewsletterToken(token, "confirm", now + 60_001), null);
});

test("GA4 ecommerce payload contains DKK and no customer data", () => {
  const item = analyticsItem({ id: "p1", title: "Produkt", brand: "Brand", price: 149.95, variant: "M" });
  const event = ecommercePayload(198.95, [item], "GP-TEST-1");
  assert.deepEqual(event, { currency: "DKK", value: 198.95, transaction_id: "GP-TEST-1", items: [{ item_id: "p1", item_name: "Produkt", item_brand: "Brand", item_variant: "M", price: 149.95, quantity: 1 }] });
});

test("client cart rejects a second copy of the only available exact variant", () => {
  const green = { id: "flow", stock: 10, selectedVariant: { id: "green-sm", stock: 1 } };
  const blue = { ...green, selectedVariant: { id: "blue-sm", stock: 1 } };
  assert.equal(exceedsCartStock([], [green]), false);
  assert.equal(exceedsCartStock([{ id: "first", items: [green] }], [green]), true);
  assert.equal(exceedsCartStock([{ id: "first", items: [green] }], [blue]), false);
  assert.equal(exceedsCartStock([{ id: "first", items: [green] }], [green], "first"), false);
});

test("stock guard counts mixed individually sold and giftboxed units and duplicate additions", () => {
  const p = { id: "baby", stock: 2 };
  const q = { id: "oil", stock: 5 };
  const cart = [{ id: "gift", items: [p, q] }, { id: "single", items: [p] }];
  assert.equal(exceedsCartStock(cart, [p]), true);
  assert.equal(exceedsCartStock(cart, [p, q]), true);
  assert.equal(exceedsCartStock(cart, [p, q], "gift"), false);
  assert.equal(exceedsCartStock([], [{ ...p, stock: 1 }, { ...p, stock: 1 }]), true);
  assert.equal(exceedsCartStock([{ id: "gift", items: [{ ...p, stock: 99 }] }], [{ ...p, stock: 1 }]), true);
  assert.equal(exceedsCartStock([{ id: "gift", items: [p] }], [q]), false);
});

test("all frontend purchase entrypoints use shared stock guard", async () => {
  const files = ["../app/products/[id]/AddToCartButton.tsx", "../app/giftboxes/[id]/AddGiftboxToCartButton.tsx", "../app/page.tsx"];
  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.match(source, /exceedsCartStock\(/);
  }
});
