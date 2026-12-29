// Lost responses, retries and concurrent payments: one purchase settles once.
// Run: node test/payment-retry.js   (from consenti-server/; part of npm test)
//
// Path A only, with Blocksee pointed at a closed local port, so nothing leaves
// this machine: the seal fails, which the demo allows, and payment runs as usual.
// Settlement is simulated. These tests cover application behavior, not a
// payment rail.

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const x402 = require('../x402');
const { createAcme } = require('../acme');

const PORT = 4795;
const BASE = `http://localhost:${PORT}`;

const clone = (o) => JSON.parse(JSON.stringify(o));
const encode = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
async function call(method, route, body, headers = {}) {
  const r = await fetch(BASE + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json(), receipt: r.headers.get('payment-response') };
}

// Accept the terms as the full-authority agent and fetch the payment offer.
async function newPurchase() {
  const evaluation = (await call('POST', '/acme/agent/evaluate', { agent: 'full', directory_url: `${BASE}/.well-known/agreements.json`, action: 'subscription_purchase' })).body;
  const { record, agreement_hash } = (await call('POST', '/acme/agent/accept', { agent: 'full', terms_ref: evaluation.terms_ref, publisher: evaluation.publisher })).body;
  assert.equal((await call('POST', '/api/agreements/accept', record)).status, 201);
  const id = record.agreement_id;
  const offer = await call('POST', '/api/subscribe', null, { 'X-Agreement-Id': id });
  assert.equal(offer.status, 402);
  return { id, request: { agent: 'full', payment_required: offer.body, record, agreement_hash } };
}
const sign = (purchase) => call('POST', '/acme/agent/pay', purchase.request);
const submit = (purchase, payload) => call('POST', '/api/subscribe', null, { 'X-Agreement-Id': purchase.id, 'PAYMENT-SIGNATURE': encode(payload) });
const stored = async (purchase) => (await call('GET', `/api/agreements/${purchase.id}`)).body.payment;

// A second, validly bound payment for the same purchase, as a careless or
// hostile buyer would build it: same agreement, new salt, so a new nonce.
function anotherPayment(payload, { seq = 0 } = {}) {
  const other = clone(payload);
  const info = other.extensions.consenti.info;
  info.nonce_salt = crypto.randomBytes(16).toString('base64url');
  info.payment_seq = seq;
  other.payload.authorization.nonce = x402.deriveNonce(info.agreement_hash, info.authority_commitment, info.nonce_salt, seq);
  return other;
}

// Submit a payment and hang up without reading the answer.
function submitAndHangUp(purchase, payload) {
  return new Promise((resolve) => {
    const req = http.request(`${BASE}/api/subscribe`, { method: 'POST', headers: { 'X-Agreement-Id': purchase.id, 'PAYMENT-SIGNATURE': encode(payload) } });
    req.on('error', () => {});
    req.on('close', resolve);
    req.end(() => setTimeout(() => req.destroy(), 5));
  });
}

const tests = {
  'seller: two different payments sent together settle once': async () => {
    for (let i = 0; i < 10; i++) {
      const purchase = await newPurchase();
      const first = (await sign(purchase)).body;
      const answers = await Promise.all([submit(purchase, first), submit(purchase, anotherPayment(first)), submit(purchase, anotherPayment(first))]);
      assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
      assert.equal(new Set(answers.map((a) => a.body.settlement?.transaction)).size, 1, 'more than one settlement for one purchase');
      assert.equal(answers.filter((a) => a.body.submitted_payment === 'not_settled').length, 2);
    }
  },
  'seller: the same payment sent twice at once settles once, and both get the receipt': async () => {
    for (let i = 0; i < 10; i++) {
      const purchase = await newPurchase();
      const payload = (await sign(purchase)).body;
      const answers = await Promise.all([submit(purchase, payload), submit(purchase, payload)]);
      assert.deepEqual(answers.map((a) => a.status), [200, 200]);
      assert.ok(answers[0].receipt);
      assert.equal(answers[0].receipt, answers[1].receipt);
    }
  },
  'seller: a retry after success returns the original receipt': async () => {
    const purchase = await newPurchase();
    const payload = (await sign(purchase)).body;
    const first = await submit(purchase, payload);
    const retry = await submit(purchase, payload);
    assert.equal(retry.status, 200);
    assert.equal(retry.receipt, first.receipt);
    assert.deepEqual(retry.body.settlement, first.body.settlement);
    assert.equal(retry.body.submitted_payment, 'already_settled');
  },
  'seller: a different payment after success is not settled': async () => {
    const purchase = await newPurchase();
    const payload = (await sign(purchase)).body;
    const first = await submit(purchase, payload);
    const second = await submit(purchase, anotherPayment(payload));
    assert.equal(second.body.submitted_payment, 'not_settled');
    assert.equal(second.receipt, first.receipt);
    assert.equal((await stored(purchase)).nonce, payload.payload.authorization.nonce);
  },
  'seller: raising the counter does not buy a second settlement': async () => {
    const purchase = await newPurchase();
    const payload = (await sign(purchase)).body;
    const early = await submit(purchase, anotherPayment(payload, { seq: 1 }));
    assert.equal(early.status, 402);
    assert.equal(early.body.seller_check.steps.nonce, 'fail');
    const first = await submit(purchase, payload);
    assert.equal(first.status, 200);
    const late = await submit(purchase, anotherPayment(payload, { seq: 1 }));
    assert.equal(late.body.submitted_payment, 'not_settled');
    assert.equal(late.receipt, first.receipt);
  },
  'seller: a refused payment does not block the good one behind it': async () => {
    const purchase = await newPurchase();
    const payload = (await sign(purchase)).body;
    const bad = clone(payload);
    bad.payload.authorization.nonce = '0x' + '11'.repeat(32);
    const [refused, paid] = await Promise.all([submit(purchase, bad), submit(purchase, payload)]);
    assert.equal(paid.status, 200);
    // Whichever is handled first, the bad payment is never the one settled.
    assert.ok(refused.status === 402 || refused.body.submitted_payment === 'not_settled');
    assert.equal((await stored(purchase)).nonce, payload.payload.authorization.nonce);
  },
  'seller: an expired authorization is not settled': async () => {
    const purchase = await newPurchase();
    const expired = (await sign(purchase)).body;
    expired.payload.authorization.validBefore = String(Math.floor(Date.now() / 1000) - 1);
    const answer = await submit(purchase, expired);
    assert.equal(answer.status, 402);
    assert.equal(answer.body.seller_check.steps.payment_terms, 'fail');
  },
  'buyer: asking again for the same purchase returns the payload already signed': async () => {
    const purchase = await newPurchase();
    const [a, b] = await Promise.all([sign(purchase), sign(purchase)]);
    const c = await sign(purchase);
    assert.deepEqual(a.body, b.body);
    assert.deepEqual(a.body, c.body);
  },
  'buyer: will not sign a second payment for the same purchase at a new price': async () => {
    const purchase = await newPurchase();
    await sign(purchase);
    const changed = clone(purchase);
    changed.request.payment_required.accepts[0].amount = '61000000';
    assert.equal((await sign(changed)).status, 409);
  },
  'buyer: signs again after expiry with the same nonce': async () => {
    const purchase = await newPurchase();
    // The buyer's code runs in this process here, so its clock can be moved.
    const buyer = createAcme({ fetchRef: fetch, signer: { name: 'Test', email: 'test@example.com' }, blockseeApiBase: BASE });
    const ask = async () => (await buyer.handle({ method: 'POST', pathname: '/acme/agent/pay', origin: BASE, body: purchase.request })).body;
    const first = await ask();
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 301 * 1000;
      const second = await ask();
      const [a, b] = [first, second].map((p) => p.payload.authorization);
      assert.ok(Number(b.validBefore) > Number(a.validBefore));
      assert.equal(b.nonce, a.nonce);
    } finally { Date.now = realNow; }
  },
  'both: a lost response is recovered without a second payment': async () => {
    const purchase = await newPurchase();
    const payload = (await sign(purchase)).body;
    await submitAndHangUp(purchase, payload);
    const again = (await sign(purchase)).body;
    const recovered = await submit(purchase, again);
    assert.equal(recovered.status, 200);
    assert.ok(recovered.receipt);
    const payment = await stored(purchase);
    assert.equal(payment.nonce, payload.payload.authorization.nonce);
    assert.deepEqual(recovered.body.settlement, payment.settlement);
  },
};

async function run() {
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try { await test(); console.log('ok  ' + name); } catch (err) { failed++; console.error('FAILED  ' + name + '\n        ' + err.message.split('\n')[0]); }
  }
  console.log(failed ? `\n${failed} failed.` : '\nAll payment retry checks passed.');
  return failed ? 1 : 0;
}

// BLOCKSEE_API_BASE points at a closed local port, so even a key found on this
// machine cannot reach a real Blocksee.
const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT: String(PORT), BLOCKSEE_API_BASE: 'http://127.0.0.1:9', BLOCKSEE_API_KEY: 'bsk_test' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let started = false;
child.stdout.on('data', (d) => {
  if (started || !String(d).includes('Consenti demo server')) return;
  started = true;
  run().catch((err) => { console.error(err); return 1; }).then((code) => { child.kill(); process.exit(code); });
});
