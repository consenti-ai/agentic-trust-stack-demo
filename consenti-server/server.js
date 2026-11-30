// The seller's side of the demo: the Blocksee Sales Agent's Consenti server.
//
// What it implements, and against which document:
//
//   Consenti Discovery v0.1 (current field names): a terms directory at
//     /.well-known/agreements.json, a canonical terms document addressed by
//     hash, a 409 gate, and an acceptance endpoint.
//   Authority to Accept Terms v0.3 (draft): the seller-side Level 1A check on
//     an agent's signed acceptance record (authority.js).
//   Signature Routing v0.1 (draft proposal): when the buyer's agent may not
//     accept alone, it sends a signature request; the gate stays closed (202,
//     then 409 signatures_pending) until people have signed at the agreements
//     service, which here is Blocksee.
//   x402 Binding v0.2 (draft proposal): after acceptance, payment runs over
//     x402 with the acceptance carried in the payment exchange and the payment
//     nonce derived from the agreement hash. SETTLEMENT IS SIMULATED.
//
// Blocksee records every acceptance. A human-signed agreement is a Blocksee
// agreement; every acceptance record, signed by people or accepted by an
// agent alone, has its agreement_hash sealed through Blocksee, which anchors
// it on Ethereum (Sepolia on staging) and lists it under Sealed Documents.
//
// The buyer (Acme and its agents) lives in acme.js under /acme. Both sides
// share this process for the demo and talk to each other only over HTTP.
//
// State is in memory and does not survive a restart.

const http = require('http');
const fs = require('fs');
const path = require('path');
const lib = require('./lib');
const x402 = require('./x402');
const blocksee = require('./blocksee');
const { createAcme } = require('./acme');
const { createAuthorityChecker } = require('./authority');
const { renderReceiptPdf } = require('./pdf');

const PORT = Number(process.env.PORT || 4090);
const POLL_INTERVAL_MS = Number(process.env.BLOCKSEE_POLL_MS || 60 * 1000);
const PENDING_TTL_MS = 7 * 24 * 3600 * 1000;

// Where simulated payments are "sent". Declared inside the signed terms
// document, as the x402 binding requires of a payTo address.
const PAY_TO = process.env.X402_PAY_TO || '0x000000000000000000000000000000000000dEaD';

// Blocksee requires an owner party on every agreement; this is the seller.
const OWNER_PARTY = { name: 'Blocksee (FHBK Technologies Inc)', email: process.env.BLOCKSEE_OWNER_EMAIL || 'forsteric@gmail.com', is_owner: true };

// The person who signs for the buyer when its agent routes for signature.
// This must be a real inbox: Blocksee silently drops invitations to fake
// domains. The seller only sends signing invitations to this address, so the
// acceptance endpoint cannot be used to mail arbitrary people.
const BUYER_SIGNER = { name: 'Acme Corp (ProcureBot)', email: process.env.DEMO_BUYER_SIGNER_EMAIL || 'eric@blocksee.co' };

// Certisyn's own SecretVM domain, per Alex @ SCRT Labs (2026-07-15). It is
// ephemeral: SecretVM has no in-place update, so it changes when they redeploy.
const CERTISYN_DOMAIN = process.env.CERTISYN_DOMAIN || 'plum-cicada.vm.scrtlabs.com';

const BOOT_TIME = new Date().toISOString();
const GATED = { '/api/subscribe': 'subscription_purchase', '/api/access': 'api_access' };

// ── Terms ────────────────────────────────────────────────────────────────
// Sample terms for the demo, not reviewed by counsel. A change to any byte
// here is a new document with a new hash; bump the version when you edit.
const TERMS = {
  schema: 'consenti/terms/v0.1',
  title: 'Blocksee Professional API Terms',
  version: 'v5',
  effective_from: '2026-11-29T00:00:00Z',
  recital: "These terms govern a Subscriber's access to Blocksee's Professional API. They must be accepted before any subscription or API-access transaction proceeds.",
  clauses: [
    { id: 'subscription', heading: 'Subscription', text: 'Subscriber subscribes to Blocksee Professional API access at $60 USD per month, billed monthly, payable in USDC over x402.' },
    { id: 'usage', heading: 'Usage Rights', text: 'Subscriber is granted 10,000 API calls per month, covering create_agreement, seal_document, and verify_hash endpoints. Rate limits apply per the API documentation.' },
    { id: 'acceptance', heading: 'Acceptance', text: 'These terms may be accepted by an automated agent acting within authority granted by Subscriber, or by a person signing for Subscriber. Under UETA Section 14 and ESIGN, a contract may be formed by the action of an electronic agent.' },
    { id: 'terms_before_transactions', heading: 'Terms Before Transactions', text: "All API transactions executed by authorized agents are subject to Blocksee's Terms of Service." },
    { id: 'governing_law', heading: 'Governing Law', text: 'This agreement is governed by the laws of the State of California.' },
  ],
  pricing: { amount: '60.00', currency: 'USD', period: 'P1M' },
  payment: { rail: 'x402', scheme: 'exact', network: x402.NETWORK, asset: x402.USDC, pay_to: PAY_TO },
};
const TERMS_PATH = '/.well-known/agreements/api-terms-v5.json';
let TERMS_CANONICAL;   // the exact bytes served; sha256 of these is the terms hash
let TERMS_HASH;

const sellerKey = lib.generateKey(); // signs seller_check records; demo key

// ── State ────────────────────────────────────────────────────────────────
const agreements = new Map();  // agreement_id -> { record, agreement_hash, mode, authority_check, anchoring, payment, ... }
const pending = new Map();     // pending_id   -> signature request awaiting signatures
const usedNonces = new Set();

// ── HTTP helpers ─────────────────────────────────────────────────────────
// Behind SecretVM's Traefik the public scheme is https; locally it is http.
const scheme = { current: 'http' };
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function publicOrigin(req) {
  // Our own loopback fetches (see fetchRef) carry the public origin they were
  // made on behalf of, so URLs and DIDs come out the same as for the caller.
  const internal = req.headers['x-internal-public-origin'];
  if (internal && isLoopback(req)) return internal;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  scheme.current = proto;
  ownHost = req.headers.host;
  return `${proto}://${req.headers.host}`;
}

// The two sides fetch each other's documents by public URL. Inside one
// process that URL may not be reachable from the container (TLS terminates at
// the proxy), so same-host URLs are fetched over loopback instead.
let ownHost = null;
async function fetchRef(url) {
  const u = new URL(url);
  const local = u.host === ownHost;
  const target = local ? `http://127.0.0.1:${PORT}${u.pathname}${u.search}` : url;
  const response = await fetch(target, local ? { headers: { 'X-Internal-Public-Origin': u.origin } } : undefined);
  if (!response.ok) throw new Error(`GET ${u.pathname} returned ${response.status}`);
  return response;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 256 * 1024) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

const acme = createAcme({ fetchRef, signer: BUYER_SIGNER, blockseeApiBase: blocksee.API_BASE });
const authority = createAuthorityChecker({ fetchRef, scheme: () => scheme.current });

// ── Discovery ────────────────────────────────────────────────────────────
const termsRef = (origin) => ({ terms_hash: TERMS_HASH, terms_url: origin + TERMS_PATH, terms_version: TERMS.version, terms_title: TERMS.title });
const publisher = (origin) => ({ identifier: { type: 'domain', value: new URL(origin).host }, display_name: 'Blocksee (FHBK Technologies Inc)' });

function directory(origin) {
  return {
    protocol_version: 'consenti/discovery/v0.1',
    publisher: publisher(origin),
    updated_at: BOOT_TIME,
    terms: [{
      terms_ref: origin + TERMS_PATH,
      terms_hash: TERMS_HASH,
      terms_title: TERMS.title,
      terms_version: TERMS.version,
      applies_to: { paths: ['/api/*'], actions: Object.values(GATED), acceptor_types: ['human', 'agent'] },
      required: true,
      effective_from: TERMS.effective_from,
      effective_until: null,
      // Authority v0.3 §12.1: what authority an agent must show.
      requires_authority: { minimum_status: 'granted_only', accepted_sources: ['consenti_native'] },
      // Signature Routing v0.1 (draft proposal): this seller accepts a
      // completed signature from any agreements service and also signs.
      signature_routing: { accepted_services: ['*'], countersign: true },
    }],
    acceptance_endpoint: `${origin}/api/agreements/accept`,
    verification: { anchor_chains: [blocksee.IS_PRODUCTION ? 'ethereum-mainnet' : 'ethereum-sepolia'] },
  };
}

function agreementRequired(origin, action) {
  return {
    error: 'agreement_required',
    terms_ref: origin + TERMS_PATH,
    terms_hash: TERMS_HASH,
    acceptance_endpoint: `${origin}/api/agreements/accept`,
    attempted_action: action,
  };
}

// ── Blocksee recording ───────────────────────────────────────────────────
// Record an acceptance in Blocksee. Acceptance is valid between the parties
// while anchoring is pending or if sealing fails; the result says which
// happened.
//
// BLOCKSEE_SEAL_MODE=receipt (default): Blocksee stores a readable PDF receipt
// naming the terms, the acceptor, the authority and the agreement hash, and
// anchors the receipt's hash. Someone opening the seal can see what was
// accepted. The anchored hash is then the receipt's, which contains the
// agreement hash; it is not the agreement hash itself.
// BLOCKSEE_SEAL_MODE=hash: Blocksee anchors the agreement hash alone and
// stores nothing (zero custody). Nothing can be opened from the seal.
// If the receipt upload fails, the hash-only seal is tried before giving up.
const SEAL_MODE = process.env.BLOCKSEE_SEAL_MODE === 'hash' ? 'hash' : 'receipt';

function receiptSections(origin, record, agreementHash, authorityCheck) {
  const routing = record.extensions?.['consenti/signature-routing/v0.1'];
  const who = record.acceptor.acceptor_type === 'agent'
    ? [['Accepted by', 'An AI agent, acting alone under a grant from its principal'], ['Agent', record.acceptor.identifier.value]]
    : [['Accepted by', 'A person, by signature'], ['Signer', record.acceptor.identifier.value]];
  const authority = record.acceptor.acceptor_type === 'agent'
    ? [
      ['Status', record.authority?.status || 'not stated'],
      ['Grant', record.authority?.grant?.ref || 'none'],
      ['Grant hash', record.authority?.grant?.grant_hash || 'none'],
      ['Seller\'s authority check', authorityCheck ? authorityCheck.result : 'not run'],
    ]
    : [
      ['Status', 'No agent authority asserted. The agent routed the agreement for human signature.'],
      ['Reason for routing', routing?.routed_by?.reason || 'not stated'],
      ['Signed through', `${routing?.completion?.service || 'agreements service'}, agreement ${routing?.completion?.service_agreement_uuid || 'not stated'}`],
      ['Signed document hash', routing?.completion?.rendering_hash || 'not stated'],
      ['Signatures attested by', routing?.completion?.attested_by || 'not stated'],
    ];
  return [
    { heading: 'What was accepted', rows: [
      ['Terms', `${TERMS.title} ${TERMS.version}`],
      ['Published at', origin + TERMS_PATH],
      ['Terms hash', TERMS_HASH],
      ['Price', `${lib.money(TERMS.pricing)} ${TERMS.pricing.currency} per month`],
    ] },
    { heading: 'Who accepted', rows: [...who, ['Accepted at', record.acceptor.accepted_at]] },
    { heading: 'Authority', rows: authority },
    { heading: 'The record', rows: [
      ['Agreement ID', record.agreement_id],
      ['Agreement hash', agreementHash],
      ['Seller', new URL(origin).host],
    ] },
  ];
}

async function sealAcceptance(origin, record, agreementHash, authorityCheck) {
  const base = { method: 'evm', chain_id: blocksee.CHAIN_ID, agreement_hash: agreementHash, provider: 'blocksee' };
  const done = (seal, extra) => ({
    ...base, ...extra,
    transaction_ref: seal.blockchain_tx_hash || null, anchored_at: null,
    seal_uuid: seal.uuid, sealed_at: seal.sealed_at,
    status: seal.blockchain_tx_hash ? 'anchored' : 'queued',
  });
  let receiptError = null;
  if (SEAL_MODE === 'receipt') {
    try {
      const pdf = await renderReceiptPdf({
        title: 'Terms acceptance receipt',
        subtitle: `${TERMS.title} ${TERMS.version}, accepted ${record.acceptor.accepted_at}`,
        sections: receiptSections(origin, record, agreementHash, authorityCheck),
        terms: TERMS,
        footer: 'This receipt is a rendering for people, produced by the seller. The agreement hash above is what the Consenti verifier checks against the acceptance record. Demo data: the terms are sample text that counsel has not reviewed, and payment settlement in this demo is simulated.',
      });
      const receiptHash = 'sha256:' + lib.sha256Hex(pdf);
      const seal = await blocksee.sealFile(pdf, `consenti-acceptance-${record.agreement_id}.pdf`);
      return done(seal, { sealed: 'receipt', sealed_hash: receiptHash, file_stored: true });
    } catch (err) {
      receiptError = err.message;
    }
  }
  try {
    const seal = await blocksee.sealHash(agreementHash, `consenti-acceptance-${record.agreement_id}.json`);
    return done(seal, { sealed: 'agreement_hash', sealed_hash: agreementHash, file_stored: false, ...(receiptError ? { receipt_error: receiptError } : {}) });
  } catch (err) {
    return { method: 'none', agreement_hash: agreementHash, provider: 'blocksee', status: 'seal_failed', error: err.message, ...(receiptError ? { receipt_error: receiptError } : {}) };
  }
}

// ── Acceptance by an agent ───────────────────────────────────────────────
async function acceptRecord(origin, record) {
  const v = await lib.verifier();
  if (record?.terms_ref?.terms_hash !== TERMS_HASH) {
    return { status: 409, body: { error: 'stale_terms_hash', detail: 'The terms_hash in the record does not match the current terms.', current_terms_hash: TERMS_HASH } };
  }
  if (record.publisher?.identifier?.value !== new URL(origin).host) {
    return { status: 400, body: { error: 'wrong_publisher', detail: 'The record names a different publisher.' } };
  }
  if (record.acceptor?.acceptor_type !== 'agent') {
    return { status: 400, body: { error: 'unsupported_acceptor', detail: 'People accept through signature routing. Send a signature request.' } };
  }
  if (!(record.canonicalization?.excluded_fields || []).includes('authority')) {
    return { status: 400, body: { error: 'authority_not_excluded', detail: 'Records carrying authority must list it in canonicalization.excluded_fields.' } };
  }

  // The directory asks for at least granted_only. An agent that asserts no
  // grant, or one whose grant does not cover this commitment, is refused and
  // pointed at signature routing.
  const status = record.authority?.status;
  const routingHint = { signature_routing: directory(origin).terms[0].signature_routing, acceptance_endpoint: `${origin}/api/agreements/accept` };
  if (!['granted_only', 'authorized'].includes(status)) {
    return { status: 403, body: { error: 'authority_required', minimum_status: 'granted_only', accepted_sources: ['consenti_native'], ...routingHint } };
  }
  const authorityCheck = await authority.check(record, {
    value: lib.money(TERMS.pricing), currency: TERMS.pricing.currency, counterparty: new URL(origin).host,
  });
  const { grant: _grant, ...authorityReport } = authorityCheck;
  if (authorityCheck.result !== 'valid') {
    return { status: 403, body: { error: 'authority_not_verified', authority_check: authorityReport, ...routingHint } };
  }

  const agreementHash = 'sha256:' + v.computeAgreementHash(record);
  const anchoring = await sealAcceptance(origin, record, agreementHash, authorityReport);
  agreements.set(record.agreement_id, {
    record, agreement_hash: agreementHash, mode: 'agent', authority_check: authorityReport, anchoring, payment: null,
  });
  return { status: 201, body: { status: 'accepted', agreement_id: record.agreement_id, agreement_hash: agreementHash, authority_check: authorityReport, anchoring } };
}

// ── Signature routing ────────────────────────────────────────────────────
async function acceptSignatureRequest(origin, request) {
  if (request?.terms_ref?.terms_hash !== TERMS_HASH) {
    return { status: 409, body: { error: 'stale_terms_hash', current_terms_hash: TERMS_HASH } };
  }
  if (request.mode !== 'human_acceptance') {
    return { status: 400, body: { error: 'unsupported_mode', detail: 'This demo implements human_acceptance only.' } };
  }
  const signers = request.signers || [];
  if (signers.length !== 1 || String(signers[0].email).toLowerCase() !== BUYER_SIGNER.email.toLowerCase()) {
    return { status: 400, body: { error: 'signer_not_allowed', detail: 'This server sends signing invitations only to its configured buyer signer.' } };
  }

  const ref = termsRef(origin);
  const parties = [OWNER_PARTY, { name: signers[0].name || BUYER_SIGNER.name, email: signers[0].email, is_owner: false }];
  let created;
  try {
    created = await blocksee.createAgreementForSignature({
      title: `${TERMS.title} ${TERMS.version} — ${parties[1].name}`,
      recital: TERMS.recital, clauses: TERMS.clauses, parties, termsRef: ref,
    });
  } catch (err) {
    return { status: 502, body: { error: 'agreements_service_failed', detail: err.message } };
  }

  const pendingId = 'pend_' + lib.ulid();
  const entry = {
    pending_id: pendingId, origin, status: 'signatures_pending', request,
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + PENDING_TTL_MS).toISOString(),
    terms_binding: {
      terms_hash: TERMS_HASH, terms_url: ref.terms_url, rendering_hash: created.rendering_hash,
      service: 'blocksee', service_agreement_id: created.agreement.id, service_agreement_uuid: created.agreement.uuid,
    },
    signers: parties.map((p) => ({ name: p.name, signed: false })),
    last_checked: null, agreement_id: null,
  };
  pending.set(pendingId, entry);
  return { status: 202, body: publicPending(entry) };
}

function publicPending(entry) {
  const { request: _request, origin, refreshing: _refreshing, ...rest } = entry;
  return { ...rest, status_url: `${origin}/api/agreements/pending/${entry.pending_id}`, service_network: blocksee.NETWORK };
}

// Blocksee has no webhook, so signature status is polled. When every party
// has signed, build the acceptance record with the person as the acceptor.
async function refreshPending(entry) {
  if (entry.status !== 'signatures_pending' || entry.refreshing) return entry;
  if (Date.now() > Date.parse(entry.expires_at)) { entry.status = 'expired'; return entry; }
  entry.refreshing = true;
  try {
    return await completeIfSigned(entry);
  } finally {
    entry.refreshing = false;
  }
}

async function completeIfSigned(entry) {
  let agreement;
  try {
    agreement = await blocksee.getAgreement(entry.terms_binding.service_agreement_id);
  } catch (err) {
    entry.last_error = err.message;
    return entry;
  }
  entry.last_checked = new Date().toISOString();
  const parties = Array.isArray(agreement.parties) ? agreement.parties : [];
  entry.signers = parties.map((p) => ({ name: p.name, signed: Boolean(p.signed) }));
  if (!parties.length || !parties.every((p) => p.signed)) return entry;

  const v = await lib.verifier();
  const request = entry.request;
  const now = new Date().toISOString();
  const record = {
    protocol_version: 'consenti/v0.1',
    agreement_id: lib.ulid(),
    created_at: now,
    publisher: publisher(entry.origin),
    acceptor: {
      acceptor_type: 'human',
      identifier: { type: 'email', value: request.signers[0].email },
      display_name: request.signers[0].name || null,
      // The time this server saw the signatures complete. Blocksee's own
      // record holds the time each person signed.
      accepted_at: now,
    },
    terms_ref: termsRef(entry.origin),
    acceptance_method: 'signature',
    jurisdiction: { governing_law: 'US-CA', legal_basis: ['UETA-14', 'ESIGN-7001'] },
    anchoring: null,
    signatures: null,
    canonicalization: { method: 'RFC8785', hash_algorithm: 'SHA-256', excluded_fields: ['anchoring', 'signatures', 'authority'] },
    extensions: {
      'consenti/signature-routing/v0.1': {
        mode: request.mode,
        routed_by: request.routed_by || null,
        completion: {
          ...entry.terms_binding,
          signer_commitments: parties.map((p) => 'sha256:' + lib.sha256Hex(String(p.email || p.name).toLowerCase())),
          // The service, not each signer's own key, vouches that they signed.
          attested_by: 'service',
          completed_at: now,
        },
      },
    },
  };
  const agreementHash = 'sha256:' + v.computeAgreementHash(record);
  const anchoring = await sealAcceptance(entry.origin, record, agreementHash, null);
  agreements.set(record.agreement_id, { record, agreement_hash: agreementHash, mode: 'human', authority_check: null, anchoring, payment: null });
  entry.status = 'accepted';
  entry.agreement_id = record.agreement_id;
  entry.agreement_hash = agreementHash;
  entry.anchoring = anchoring;
  return entry;
}

// ── x402: the seller check before settlement (binding §4) ───────────────
async function sellerCheck(origin, agreement, payload) {
  const v = await lib.verifier();
  const steps = {};
  const notes = {};
  const info = payload?.extensions?.consenti?.info;
  const auth = payload?.payload?.authorization || {};
  const offered = x402.buildPaymentRequired({ resourceUrl: '', price: TERMS.pricing, payTo: PAY_TO, termsRef: {} }).accepts[0];
  const policy = x402.acceptancePolicy();

  // 1. Terms: the inline acceptance names the published terms and is the
  //    record this agreement id was accepted under.
  const record = info?.acceptance;
  const inlineHash = record ? 'sha256:' + v.computeAgreementHash(record) : null;
  steps.terms = record && record.terms_ref?.terms_hash === TERMS_HASH && inlineHash === agreement.agreement_hash && info.agreement_hash === agreement.agreement_hash ? 'pass' : 'fail';

  // 2. Level: which evidence band the commitment value falls in.
  const paidUsd = x402.valueInCurrency(auth.value || '0', policy.asset_valuation, 'USD');
  const commitmentValue = Math.max(lib.money(TERMS.pricing), paidUsd || 0);
  const needed = x402.requiredStatus(policy, commitmentValue);
  if (agreement.mode === 'human') {
    steps.level = 'pass';
    notes.level = `band requires ${needed}; a person accepted directly, so no agent authority is asserted or needed`;
  } else {
    steps.level = x402.STATUS_RANK[record?.authority?.status] >= x402.STATUS_RANK[needed] ? 'pass' : 'fail';
    notes.level = `band requires ${needed}; record asserts ${record?.authority?.status}`;
  }

  // 3. Authority, scope and revocation, rerun at payment time for an agent.
  let grant = null;
  if (agreement.mode === 'agent' && record) {
    const check = await authority.check(record, { value: commitmentValue, currency: 'USD', counterparty: new URL(origin).host });
    grant = check.grant;
    steps.authority = ['grant', 'validity', 'signature_binding'].every((s) => check.steps[s] === 'pass') ? 'pass' : 'fail';
    steps.scope = check.steps.scope || 'fail';
    steps.revocation = check.steps.revocation || 'fail';
    Object.assign(notes, check.notes);
  } else {
    steps.authority = steps.scope = steps.revocation = 'not_applicable';
  }

  // 4. Payment account: the payer is one of the accounts the principal
  //    listed in the grant, on this network.
  if (grant) {
    const accounts = (grant.scope.payment_accounts || []).map((a) => a.toLowerCase());
    steps.payment_account = accounts.includes(`${payload.accepted?.network}:${auth.from}`.toLowerCase()) ? 'pass' : 'fail';
  } else {
    steps.payment_account = 'not_applicable';
    notes.payment_account = 'no grant on this path; the payment is tied to the agreement by its nonce, not to a principal-signed account list';
  }

  // 5. Nonce: recompute it from the agreement hash, the authority evidence,
  //    the salt and the sequence. Both hashes come from the record this
  //    seller accepted and stored, never from fields the payer supplies:
  //    agreement_hash does not cover `authority`, so an inline record with a
  //    swapped authority object would still pass step 1.
  const authorityCommitment = agreement.record.authority ? await lib.canonicalHash(agreement.record.authority) : x402.NO_AUTHORITY;
  try {
    const expected = x402.deriveNonce(agreement.agreement_hash, authorityCommitment, info.nonce_salt, info.payment_seq);
    steps.nonce = expected === auth.nonce && !usedNonces.has(auth.nonce) ? 'pass' : 'fail';
    if (usedNonces.has(auth.nonce)) notes.nonce = 'nonce already used';
  } catch (err) {
    steps.nonce = 'fail';
    notes.nonce = err.message;
  }

  // 6. Payment terms: payee, asset, network and amount are the ones offered,
  //    and the payee is the one declared in the terms document.
  const accepted = payload?.accepted || {};
  steps.payment_terms = auth.to === PAY_TO && TERMS.payment.pay_to === PAY_TO && accepted.asset === offered.asset
    && accepted.network === offered.network && auth.value === offered.amount && accepted.amount === offered.amount ? 'pass' : 'fail';

  const values = Object.values(steps);
  const unknown = Object.keys(steps).filter((k) => steps[k] === 'unknown');
  const result = values.includes('fail') ? 'fail' : unknown.some((k) => !policy.accept_unknown.includes(k)) ? 'unknown' : 'pass';
  const signed = await lib.signObject({
    agreement_hash: agreement.agreement_hash, authority_commitment: authorityCommitment, result, steps, notes,
    accepted_unknown: unknown.filter((k) => policy.accept_unknown.includes(k)),
    checked_at: new Date().toISOString(),
  }, sellerKey.privateKey, `${lib.didWeb(origin)}#key-1`);
  return signed;
}

async function handleGated(req, res, origin, action) {
  const agreementId = req.headers['x-agreement-id'];
  const pendingId = req.headers['x-pending-id'];
  const link = { Link: `<${origin}/.well-known/agreements.json>; rel="agreement-directory"` };

  if (pendingId && pending.has(pendingId) && !agreementId) {
    const entry = await refreshPending(pending.get(pendingId));
    if (entry.status !== 'accepted') {
      return send(res, 409, { error: 'signatures_pending', detail: 'Terms were routed for human signature and not everyone has signed.', ...publicPending(entry), attempted_action: action }, link);
    }
  }
  const agreement = agreements.get(agreementId) || agreements.get(pending.get(pendingId)?.agreement_id);
  if (!agreement || agreement.record.terms_ref.terms_hash !== TERMS_HASH) {
    return send(res, 409, agreementRequired(origin, action), { ...link, 'Content-Type': 'application/agreement+json' });
  }
  if (agreement.payment) {
    return send(res, 200, { status: 'allowed', action, agreement_id: agreement.record.agreement_id, paid_at: agreement.payment.settled_at });
  }

  // Terms are accepted; payment is still owed. This is where x402 starts.
  const paymentRequired = x402.buildPaymentRequired({ resourceUrl: origin + req.url, price: TERMS.pricing, payTo: PAY_TO, termsRef: { terms_url: origin + TERMS_PATH, terms_hash: TERMS_HASH } });
  const header = req.headers['payment-signature'];
  if (!header) {
    return send(res, 402, paymentRequired, { 'PAYMENT-REQUIRED': x402.encodeHeader(paymentRequired) });
  }

  let payload;
  try { payload = x402.decodeHeader(header); } catch { return send(res, 400, { error: 'invalid_payment_signature_header' }); }
  if (!payload?.extensions?.consenti?.info) {
    // Binding §2.3: a payload without the extension is not settled.
    return send(res, 402, { ...paymentRequired, error: 'The consenti extension is required in PaymentPayload' }, { 'PAYMENT-REQUIRED': x402.encodeHeader(paymentRequired) });
  }
  const check = await sellerCheck(origin, agreement, payload);
  if (check.result !== 'pass') {
    return send(res, 402, { ...paymentRequired, error: 'Seller check did not pass; payment was not settled', seller_check: check }, { 'PAYMENT-REQUIRED': x402.encodeHeader(paymentRequired) });
  }

  const settlement = x402.simulateSettlement(payload);
  usedNonces.add(payload.payload.authorization.nonce);
  const settledAt = new Date().toISOString();
  settlement.extensions = { consenti: { info: {
    simulated: true,
    seller_check: check,
    // With a real settlement this would be the block time, a trusted time
    // set by the chain. Here it is this server's clock and proves nothing.
    trusted_time: { source: 'x402_settlement', simulated: true, time: settledAt },
  } } };
  agreement.payment = { settlement, settled_at: settledAt, seller_check: check };
  return send(res, 200, { status: 'allowed', action, agreement_id: agreement.record.agreement_id, settlement }, { 'PAYMENT-RESPONSE': x402.encodeHeader(settlement) });
}

// ── TEE attestation (unchanged) ──────────────────────────────────────────
async function checkAttestation(host) {
  const { checkSecretVm } = await import('secretvm-verify');
  const result = await checkSecretVm(host);
  return {
    available: true, valid: result.valid, checks: result.checks,
    platform: result.report?.cpu_type, mr_td: result.report?.cpu?.mr_td, workload: result.report?.workload,
    tls_fingerprint: result.report?.tls_fingerprint || result.report?.tls_certificate_fingerprint, errors: result.errors,
  };
}

// ── Router ───────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  try {
    const origin = publicOrigin(req);
    const url = new URL(req.url, origin);
    const { pathname } = url;

    if (req.method === 'OPTIONS') {
      return send(res, 204, '', { 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
    }

    // Layer 1: this deployment's own SecretVM attestation.
    if (req.method === 'GET' && pathname === '/api/attestation') {
      try { return send(res, 200, await checkAttestation(req.headers.host)); } catch (err) { return send(res, 200, { available: false, reason: err.message }); }
    }
    // Layer 3: Certisyn's own SecretVM deployment.
    if (req.method === 'GET' && pathname === '/api/attestation/certisyn') {
      try { return send(res, 200, await checkAttestation(CERTISYN_DOMAIN)); } catch (err) { return send(res, 200, { available: false, reason: err.message }); }
    }

    // The buyer's side.
    if (pathname.startsWith('/acme/')) {
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      const result = await acme.handle({ method: req.method, pathname, origin, body });
      return send(res, result.status, result.body);
    }

    // Discovery.
    if (req.method === 'GET' && pathname === '/.well-known/agreements.json') {
      return send(res, 200, directory(origin), { 'Content-Type': 'application/agreement-directory+json; charset=utf-8' });
    }
    if (req.method === 'GET' && pathname === TERMS_PATH) {
      // Served in canonical form, so `curl | shasum -a 256` equals terms_hash.
      return send(res, 200, TERMS_CANONICAL);
    }
    if (req.method === 'GET' && pathname === '/.well-known/did.json') {
      const did = lib.didWeb(origin);
      return send(res, 200, { '@context': ['https://www.w3.org/ns/did/v1'], id: did, verificationMethod: [{ id: `${did}#key-1`, type: 'JsonWebKey2020', controller: did, publicKeyJwk: sellerKey.jwk }] });
    }

    // Acceptance endpoint: a signed acceptance record, or a signature request.
    if (req.method === 'POST' && pathname === '/api/agreements/accept') {
      let body;
      try { body = await readJsonBody(req); } catch { return send(res, 400, { error: 'invalid_json' }); }
      const result = body.type === 'consenti/signature-request/v0.1'
        ? await acceptSignatureRequest(origin, body)
        : await acceptRecord(origin, body);
      return send(res, result.status, result.body);
    }

    const pendingMatch = pathname.match(/^\/api\/agreements\/pending\/([A-Za-z0-9_]+)$/);
    if (req.method === 'GET' && pendingMatch) {
      const entry = pending.get(pendingMatch[1]);
      if (!entry) return send(res, 404, { error: 'unknown_pending_id' });
      return send(res, 200, publicPending(await refreshPending(entry)));
    }

    // Everything a verifier needs for one agreement, with the live anchor state.
    const agreementMatch = pathname.match(/^\/api\/agreements\/([0-9A-Z]{26})$/);
    if (req.method === 'GET' && agreementMatch) {
      const agreement = agreements.get(agreementMatch[1]);
      if (!agreement) return send(res, 404, { error: 'unknown_agreement_id' });
      let blockseeLookup = null;
      if (agreement.anchoring.status !== 'seal_failed') {
        try { blockseeLookup = await blocksee.verifyHash(agreement.anchoring.sealed_hash || agreement.agreement_hash); } catch (err) { blockseeLookup = { error: err.message }; }
      }
      return send(res, 200, { ...agreement, blocksee_lookup: blockseeLookup });
    }

    // Gated actions: 409 until terms are accepted, 402 until paid.
    if (req.method === 'POST' && GATED[pathname]) {
      return await handleGated(req, res, origin, GATED[pathname]);
    }

    // The demo page, served same-origin so its fetch() calls need no CORS.
    if (req.method === 'GET' && pathname === '/demo.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(fs.readFileSync(path.join(__dirname, '..', 'demo.html'), 'utf8'));
    }

    if (req.method === 'GET' && pathname === '/') {
      return send(res, 200, {
        service: 'Blocksee Sales Agent: Consenti demo server',
        blocksee: { api_base: blocksee.API_BASE, network: blocksee.NETWORK, api_key_loaded: Boolean(blocksee.API_KEY) },
        terms_hash: TERMS_HASH,
        x402_settlement: 'simulated',
        seller_routes: [
          'GET  /.well-known/agreements.json',
          `GET  ${TERMS_PATH}`,
          'POST /api/agreements/accept            signed acceptance record, or a signature request',
          'GET  /api/agreements/pending/{id}      signature status of a routed agreement',
          'GET  /api/agreements/{agreement_id}    record, authority check, anchor state',
          'POST /api/subscribe | /api/access      409 until accepted, 402 until paid (X-Agreement-Id, X-Pending-Id, PAYMENT-SIGNATURE)',
        ],
        buyer_routes: [
          'GET  /acme/did.json, /acme/.well-known/grants/{id}.json, /acme/.well-known/delegations/revoked.json',
          'POST /acme/agent/evaluate | accept | signature-request | pay   body: { agent: "full" | "limited", ... }',
        ],
        demo: '/demo.html',
      });
    }

    return send(res, 404, { error: 'not_found' });
  } catch (err) {
    return send(res, err.status || 500, { error: 'server_error', detail: err.message });
  }
});

async function start() {
  TERMS_CANONICAL = await lib.canonical(TERMS);
  TERMS_HASH = 'sha256:' + lib.sha256Hex(TERMS_CANONICAL);
  server.listen(PORT, () => {
    console.log(`Consenti demo server on :${PORT}`);
    console.log(`terms_hash: ${TERMS_HASH}`);
    console.log(`Blocksee: ${blocksee.API_BASE} (${blocksee.NETWORK}), API key ${blocksee.API_KEY ? 'loaded' : 'MISSING'}`);
    console.log('x402 settlement: simulated');
  });
  // Background check, so a routed agreement completes even if nobody is polling.
  setInterval(() => { for (const entry of pending.values()) refreshPending(entry).catch(() => {}); }, POLL_INTERVAL_MS).unref();
}

start();
