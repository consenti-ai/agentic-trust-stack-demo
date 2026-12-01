// End-to-end check of both demo paths against a mock Blocksee API.
// Run: npm test   (from consenti-server/)
//
// The mock stands in for Blocksee's REST API only. Everything else is the
// real server: discovery, hashing, signatures, the authority check, signature
// routing and the x402 binding logic.

const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');

const MOCK_PORT = 4791;
const PORT = 4790;
const BASE = `http://localhost:${PORT}`;

const mock = { agreements: new Map(), seals: [], nextId: 100 };
const mockServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers['x-api-key'] !== 'bsk_test' && !req.url.includes('/verify/hash')) return reply(401, { message: 'unauthorized' });
    if (req.method === 'POST' && req.url === '/api/v1/agreements') {
      const id = mock.nextId++;
      const raw = Buffer.concat(chunks).toString('latin1');
      const parties = JSON.parse(raw.match(/name="parties"\r\n\r\n(.*?)\r\n/s)[1]).map((p) => ({ ...p, signed: false }));
      mock.agreements.set(id, { id, uuid: `uuid-${id}`, status: 'pending', parties });
      return reply(201, mock.agreements.get(id));
    }
    const get = req.url.match(/^\/api\/v1\/agreements\/(\d+)$/);
    if (req.method === 'GET' && get) return reply(200, mock.agreements.get(Number(get[1])));
    if (req.method === 'POST' && req.url === '/api/v1/verifications/seal') {
      const raw = Buffer.concat(chunks);
      let body;
      if ((req.headers['content-type'] || '').startsWith('multipart/form-data')) {
        // Stored seal: Blocksee hashes the uploaded file itself and accepts PDFs.
        const text = raw.toString('latin1');
        const head = text.match(/name="file"; filename="([^"]+)"\r\nContent-Type: ([^\r]+)\r\n\r\n/);
        assert.ok(head, 'stored seal must carry a file part');
        assert.equal(head[2], 'application/pdf');
        const start = head.index + head[0].length;
        const end = text.indexOf('\r\n--', start);
        const file = raw.subarray(start, end);
        assert.equal(file.subarray(0, 5).toString(), '%PDF-');
        body = { file_hash: require('crypto').createHash('sha256').update(file).digest('hex'), name: head[1], stored: true, text: file.toString('latin1') };
      } else {
        body = JSON.parse(raw.toString());
        assert.match(body.file_hash, /^[0-9a-f]{64}$/);
        body.stored = false;
      }
      mock.seals.push(body);
      return reply(201, { id: mock.seals.length, uuid: `seal-${mock.seals.length}`, name: body.name, file_hash: body.file_hash, file_stored: body.stored, sealed_at: new Date().toISOString(), verified: false, blockchain_tx_hash: null });
    }
    if (req.method === 'POST' && req.url === '/api/v1/verify/hash') {
      const { hash } = JSON.parse(Buffer.concat(chunks).toString());
      const seal = mock.seals.find((s) => s.file_hash === hash);
      return reply(200, seal ? { verified: false, pending: true, type: 'seal', seal: { name: seal.name } } : { found: false });
    }
    reply(404, { message: 'not found' });
  });
});

const post = (route, body, headers = {}) => fetch(BASE + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
const json = async (r) => ({ status: r.status, body: await r.json(), headers: r.headers });
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');

async function discoverAndEvaluate(agent) {
  const gate = await json(await post('/api/subscribe'));
  assert.equal(gate.status, 409);
  assert.equal(gate.body.error, 'agreement_required');
  assert.ok(gate.body.terms_hash.startsWith('sha256:'));
  const evaluation = await json(await post('/acme/agent/evaluate', { agent, directory_url: `${BASE}/.well-known/agreements.json`, action: 'subscription_purchase' }));
  assert.equal(evaluation.status, 200);
  assert.equal(evaluation.body.checks.terms_hash_verified, true);
  return evaluation.body;
}

async function payOverX402(agent, agreementId, record, agreementHash, tamper) {
  const challenge = await json(await post('/api/subscribe', null, { 'X-Agreement-Id': agreementId }));
  assert.equal(challenge.status, 402);
  assert.ok(challenge.headers.get('payment-required'));
  assert.equal(challenge.body.x402Version, 2);
  assert.equal(challenge.body.extensions.consenti.info.binding, 'consenti/x402-binding/v0.2');
  const payload = (await json(await post('/acme/agent/pay', { agent, payment_required: challenge.body, record, agreement_hash: agreementHash }))).body;
  if (tamper) tamper(payload);
  return json(await post('/api/subscribe', null, { 'X-Agreement-Id': agreementId, 'PAYMENT-SIGNATURE': b64(payload) }));
}

async function run() {
  // Terms document: served canonical, and its sha256 is the advertised hash.
  const dir = await (await fetch(`${BASE}/.well-known/agreements.json`)).json();
  assert.equal(dir.protocol_version, 'consenti/discovery/v0.1');
  const termsBytes = Buffer.from(await (await fetch(dir.terms[0].terms_ref)).arrayBuffer());
  assert.equal('sha256:' + require('crypto').createHash('sha256').update(termsBytes).digest('hex'), dir.terms[0].terms_hash);
  console.log('ok  terms document hashes to the advertised terms_hash');

  // ── Path A: the agent's grant covers the purchase ──
  const evalA = await discoverAndEvaluate('full');
  assert.equal(evalA.decision, 'accept');
  const signed = (await json(await post('/acme/agent/accept', { agent: 'full', terms_ref: evalA.terms_ref, publisher: evalA.publisher }))).body;
  const accepted = await json(await post('/api/agreements/accept', signed.record));
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.equal(accepted.body.authority_check.result, 'valid');
  assert.equal(accepted.body.agreement_hash, signed.agreement_hash);
  assert.equal(accepted.body.anchoring.provider, 'blocksee');
  assert.equal(accepted.body.anchoring.status, 'queued');
  // Default mode: Blocksee stores a PDF receipt and anchors the receipt's hash.
  assert.equal(accepted.body.anchoring.sealed, 'receipt');
  assert.equal(accepted.body.anchoring.file_stored, true);
  assert.equal(accepted.body.anchoring.agreement_hash, signed.agreement_hash);
  assert.equal(mock.seals.at(-1).stored, true);
  assert.match(mock.seals.at(-1).name, /^consenti-acceptance-.+\.pdf$/);
  assert.equal('sha256:' + mock.seals.at(-1).file_hash, accepted.body.anchoring.sealed_hash, 'Blocksee hashed the same receipt the seller reports');
  console.log('ok  path A: signed record accepted, authority valid, agreement_hash sealed through Blocksee');

  const badNonce = await payOverX402('full', signed.record.agreement_id, signed.record, signed.agreement_hash, (p) => { p.payload.authorization.nonce = '0x' + '11'.repeat(32); });
  assert.equal(badNonce.status, 402);
  assert.equal(badNonce.body.seller_check.steps.nonce, 'fail');
  const badPayer = await payOverX402('full', signed.record.agreement_id, signed.record, signed.agreement_hash, (p) => { p.payload.authorization.from = '0x' + '22'.repeat(20); });
  assert.equal(badPayer.body.seller_check.steps.payment_account, 'fail');
  // agreement_hash does not cover `authority`, so a record with swapped
  // authority evidence still hashes the same. The nonce must catch it.
  const swapped = JSON.parse(JSON.stringify(signed.record));
  swapped.authority.grant.grant_hash = 'sha256:' + '33'.repeat(32);
  const badAuthority = await payOverX402('full', signed.record.agreement_id, swapped, signed.agreement_hash);
  assert.equal(badAuthority.status, 402);
  assert.equal(badAuthority.body.seller_check.steps.terms, 'pass');
  assert.equal(badAuthority.body.seller_check.steps.nonce, 'fail');
  console.log('ok  path A: a payment with the wrong nonce, an unlisted payer or swapped authority evidence is not settled');

  const paid = await payOverX402('full', signed.record.agreement_id, signed.record, signed.agreement_hash);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const checkA = paid.body.settlement.extensions.consenti.info.seller_check;
  assert.equal(checkA.result, 'pass');
  for (const step of ['terms', 'level', 'authority', 'scope', 'revocation', 'payment_account', 'nonce', 'payment_terms']) assert.equal(checkA.steps[step], 'pass', step);
  assert.equal(paid.body.settlement.extensions.consenti.info.simulated, true);
  assert.ok(paid.headers.get('payment-response'));
  assert.equal((await json(await post('/api/access', null, { 'X-Agreement-Id': signed.record.agreement_id }))).status, 200);
  console.log('ok  path A: x402 seller check passes on every step, settlement simulated, access allowed');

  const lookup = await (await fetch(`${BASE}/api/agreements/${signed.record.agreement_id}`)).json();
  assert.equal(lookup.blocksee_lookup.type, 'seal');

  // Tampering with the record after signing breaks the signature binding.
  const forged = JSON.parse(JSON.stringify((await json(await post('/acme/agent/accept', { agent: 'full', terms_ref: evalA.terms_ref, publisher: evalA.publisher }))).body.record));
  forged.acceptor.display_name = 'Someone Else';
  const forgedResult = await json(await post('/api/agreements/accept', forged));
  assert.equal(forgedResult.status, 403);
  assert.equal(forgedResult.body.authority_check.steps.signature_binding, 'fail');
  console.log('ok  a record altered after signing is refused');

  // ── Path B: the price exceeds the agent's grant ──
  const evalB = await discoverAndEvaluate('limited');
  assert.equal(evalB.decision, 'route_for_signature');
  assert.equal(evalB.authority_status, 'exceeded_scope');

  // If the limited agent tried to accept anyway, the seller refuses it.
  const overreach = (await json(await post('/acme/agent/accept', { agent: 'limited', terms_ref: evalB.terms_ref, publisher: evalB.publisher }))).body;
  const refused = await json(await post('/api/agreements/accept', overreach.record));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.authority_check.steps.scope, 'fail');
  assert.ok(refused.body.signature_routing);
  console.log('ok  path B: an acceptance beyond the grant is refused with a routing hint');

  const request = (await json(await post('/acme/agent/signature-request', { agent: 'limited', terms_ref: evalB.terms_ref, reason: evalB.reason }))).body;
  const stranger = await json(await post('/api/agreements/accept', { ...request, signers: [{ name: 'X', email: 'someone@example.org' }] }));
  assert.equal(stranger.status, 400);
  const routed = await json(await post('/api/agreements/accept', request));
  assert.equal(routed.status, 202, JSON.stringify(routed.body));
  const pendingId = routed.body.pending_id;
  assert.equal(routed.body.terms_binding.terms_hash, dir.terms[0].terms_hash);
  assert.ok(routed.body.terms_binding.rendering_hash.startsWith('sha256:'));

  const stillClosed = await json(await post('/api/subscribe', null, { 'X-Pending-Id': pendingId }));
  assert.equal(stillClosed.status, 409);
  assert.equal(stillClosed.body.error, 'signatures_pending');
  console.log('ok  path B: routed to the agreements service; gate stays closed while signatures are pending');

  const agreement = mock.agreements.get(routed.body.terms_binding.service_agreement_id);
  agreement.parties[0].signed = true;
  assert.equal((await (await fetch(routed.body.status_url)).json()).status, 'signatures_pending');
  agreement.parties[1].signed = true;
  const done = await (await fetch(routed.body.status_url)).json();
  assert.equal(done.status, 'accepted');
  assert.equal(done.anchoring.sealed, 'receipt');
  assert.equal(mock.seals.at(-1).stored, true);
  assert.equal('sha256:' + mock.seals.at(-1).file_hash, done.anchoring.sealed_hash);
  assert.equal(done.anchoring.agreement_hash, done.agreement_hash);
  const human = await (await fetch(`${BASE}/api/agreements/${done.agreement_id}`)).json();
  assert.equal(human.record.acceptor.acceptor_type, 'human');
  assert.equal(human.record.extensions['consenti/signature-routing/v0.1'].completion.attested_by, 'service');
  console.log('ok  path B: once both parties sign, a human acceptance record is built and sealed');

  const paidB = await payOverX402('limited', done.agreement_id, human.record, done.agreement_hash);
  assert.equal(paidB.status, 200, JSON.stringify(paidB.body));
  const checkB = paidB.body.settlement.extensions.consenti.info.seller_check;
  assert.equal(checkB.steps.authority, 'not_applicable');
  assert.equal(checkB.steps.nonce, 'pass');
  console.log('ok  path B: payment over x402 is bound to the human-signed agreement');
  console.log('\nAll checks passed.');
}

mockServer.listen(MOCK_PORT, () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), BLOCKSEE_API_BASE: `http://127.0.0.1:${MOCK_PORT}`, BLOCKSEE_API_KEY: 'bsk_test', DEMO_BUYER_SIGNER_EMAIL: 'buyer-signer@example.com', BLOCKSEE_OWNER_EMAIL: 'owner@example.com' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let started = false;
  child.stdout.on('data', (d) => {
    if (started || !String(d).includes('Consenti demo server')) return;
    started = true;
    run().then(() => 0, (err) => { console.error('\nFAILED:', err.message); return 1; }).then((code) => { child.kill(); mockServer.close(); process.exit(code); });
  });
});
