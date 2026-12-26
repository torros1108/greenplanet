// Synthetic lifecycle model only; NOT a database or Stripe integration test.
import test from 'node:test';
import assert from 'node:assert/strict';

function demand(lines) {
  const sums = {};
  for (const [sku, n] of lines) {
    if (!Number.isSafeInteger(n) || n < 1) throw Error('quantity');
    sums[sku] = (sums[sku] || 0) + n;
  }
  return Object.fromEntries(Object.entries(sums).sort(([a],[b]) => a.localeCompare(b)));
}
class Inventory {
  constructor(stock) { this.stock = {...stock}; this.holds = new Map(); }
  available(sku) {
    return (this.stock[sku] ?? 0) - [...this.holds.values()]
      .filter(h => ['creating', 'active', 'pending'].includes(h.state))
      .reduce((n,h) => n + (h.items[sku] ?? 0), 0);
  }
  reserve(order, lines) {
    const items = demand(lines);
    const hold = this.holds.get(order);
    if (hold) return JSON.stringify(hold.items) === JSON.stringify(items) ? 'existing' : 'conflict';
    if (!Object.entries(items).every(([sku,n]) => this.available(sku) >= n)) return 'unavailable';
    this.holds.set(order, {items, state:'creating', session:null});
    return 'reserved';
  }
  bind(order, session) {
    const h = this.holds.get(order);
    if (!h || (h.session && h.session !== session)) return 'mismatch';
    if (h.session === session) return 'existing';
    if (h.state !== 'creating') return 'reconcile';
    h.session = session; h.state = 'active'; return 'bound';
  }
  event(order, session, kind) {
    const h = this.holds.get(order);
    if (!h || h.session !== session || !session) return 'reconcile';
    if (kind === 'paid') {
      if (h.state === 'consumed') return 'duplicate';
      if (h.state === 'released') return 'reconcile';
      if (!Object.entries(h.items).every(([sku,n]) => this.stock[sku] >= n)) return 'reconcile';
      for (const [sku,n] of Object.entries(h.items)) this.stock[sku] -= n;
      h.state = 'consumed'; return 'consumed';
    }
    if (h.state === 'consumed' || h.state === 'released') return 'ignored';
    if (kind === 'unpaid-complete') { h.state = 'pending'; return 'pending'; }
    if (kind === 'confirmed-terminal-unpaid') { h.state = 'released'; return 'released'; }
    return 'hold'; // local cancellation, timeout, non-authoritative expiration
  }
  confirmedNoSession(order) {
    const h = this.holds.get(order);
    if (!h || h.state !== 'creating' || h.session) return 'reconcile';
    h.state = 'released'; return 'released';
  }
}

test('legacy check then clamp can mark two orders paid for one item', () => {
  let stock = 1, paid = 0;
  const first = stock >= 1, second = stock >= 1;
  for (const allowed of [first, second]) if (allowed) { stock = Math.max(0, stock - 1); paid++; }
  assert.equal(stock, 0); assert.equal(paid, 2);
});
test('serialized exact variant reservations prevent second last-item checkout', () => {
  const i = new Inventory({'leg:S-M':1,'leg:L':1});
  assert.equal(i.reserve('a',[['leg:S-M',1]]),'reserved');
  assert.equal(i.reserve('b',[['leg:S-M',1]]),'unavailable');
  assert.equal(i.reserve('c',[['leg:L',1]]),'reserved');
  assert.equal(i.stock['leg:S-M'],1);
});
test('aggregate repeated product across mixed gift lines; failure holds nothing', () => {
  const i = new Inventory({'v':1,'x':4});
  assert.equal(i.reserve('a',[['v',1],['x',1],['v',1]]),'unavailable');
  assert.equal(i.available('x'),4); assert.equal(i.available('v'),1);
});
test('request retry same basket idempotent and changed basket rejected', () => {
  const i = new Inventory({a:2,b:2});
  assert.equal(i.reserve('r',[['a',1],['b',1]]),'reserved');
  assert.equal(i.reserve('r',[['b',1],['a',1]]),'existing');
  assert.equal(i.reserve('r',[['a',2]]),'conflict'); assert.equal(i.available('a'),1);
});
test('uncertain create blocks reuse until authoritative no-session proof', () => {
  const i = new Inventory({a:1}); i.reserve('a',[['a',1]]);
  assert.equal(i.reserve('b',[['a',1]]),'unavailable');
  assert.equal(i.confirmedNoSession('a'),'released');
  assert.equal(i.reserve('b',[['a',1]]),'reserved');
});
test('local cancel/deadline never releases and delayed unpaid remains reserved', () => {
  const i=new Inventory({a:1}); i.reserve('a',[['a',1]]); i.bind('a','s');
  assert.equal(i.event('a','s','local-cancel'),'hold');
  assert.equal(i.event('a','s','local-deadline'),'hold');
  assert.equal(i.event('a','s','unpaid-complete'),'pending');
  assert.equal(i.available('a'),0);
  assert.equal(i.event('a','s','paid'),'consumed'); assert.equal(i.stock.a,0);
});
test('paid and duplicates consume once; stale terminal event cannot release', () => {
  const i=new Inventory({a:2}); i.reserve('a',[['a',1]]); i.bind('a','s');
  assert.equal(i.event('a','s','paid'),'consumed');
  assert.equal(i.event('a','s','paid'),'duplicate');
  assert.equal(i.event('a','s','confirmed-terminal-unpaid'),'ignored');
  assert.equal(i.available('a'),1); assert.equal(i.stock.a,1);
});
test('verify session identity and release only once; late payment reconciled', () => {
  const i=new Inventory({a:1}); i.reserve('a',[['a',1]]); i.bind('a','s');
  assert.equal(i.bind('a','other'),'mismatch');
  assert.equal(i.event('a','other','confirmed-terminal-unpaid'),'reconcile');
  assert.equal(i.available('a'),0);
  assert.equal(i.event('a','s','confirmed-terminal-unpaid'),'released');
  assert.equal(i.event('a','s','confirmed-terminal-unpaid'),'ignored');
  assert.equal(i.reserve('b',[['a',1]]),'reserved');
  assert.equal(i.event('a','s','paid'),'reconcile'); assert.equal(i.stock.a,1);
});
