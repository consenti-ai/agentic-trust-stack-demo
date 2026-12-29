// The buyer's side of the demo: Acme Corp (the principal) and its two
// procurement agents. Everything here is mounted under /acme.
//
// In a real deployment this runs on the buyer's own infrastructure. For the
// demo it shares a process with the seller, but the two sides only talk over
// HTTP: the seller fetches Acme's DID document, grants and revocation list
// from the /acme URLs like any other verifier would.
//
// Keys are generated at start-up and never leave memory. They are demo keys.
//
// Two agents:
//   full     grant covers this purchase            -> accepts on its own
//   limited  grant's max_value is below the price  -> must route for signature
//
// The grant is the Consenti native credential (Authority to Accept Terms v0.3,
// Appendix A), which is the source the reference work implements Level 1A for.
// `escalation` inside accept_terms is the proposed Signature Routing field.

const crypto = require('crypto');
const lib = require('./lib');
const x402 = require('./x402');

// Simulated paying wallet. No key exists for it.
const ACME_WALLET = '0x00000000000000000000000000000000000Ac4E1';

function createAcme({ fetchRef, signer, blockseeApiBase }) {
  const bootTime = new Date();
  const principalKey = lib.generateKey();
  const agents = {
    full: { key: lib.generateKey(), name: 'Acme ProcureBot', grantId: 'procurebot', maxValue: '100.00' },
    limited: { key: lib.generateKey(), name: 'Acme ProcureBot (limited grant)', grantId: 'procurebot-limited', maxValue: '25.00' },
  };
  const grants = new Map();        // `${origin}|${agent}` -> signed credential
  const committed = { full: 0, limited: 0 }; // running total for aggregate_cap
  const payments = new Map();      // `${agreement_hash}|${payment_seq}` -> { offer, nonceSalt, last, counted }

  const principalDid = (origin) => lib.didWeb(origin, 'acme');
  const agentKeyRef = (origin, which) => `${principalDid(origin)}#agent-${which}`;
  const grantUrl = (origin, which) => `${origin}/acme/.well-known/grants/${agents[which].grantId}.json`;
  const revocationUrl = (origin) => `${origin}/acme/.well-known/delegations/revoked.json`;

  async function grantFor(origin, which) {
    const cacheKey = `${origin}|${which}`;
    if (grants.has(cacheKey)) return grants.get(cacheKey);
    const agent = agents[which];
    const identifier = { type: 'did', value: principalDid(origin) };
    const credential = await lib.signObject({
      type: 'consenti/delegation/v0.2',
      delegation_id: 'dlg_' + crypto.randomBytes(6).toString('hex'),
      principal: { identifier, commitment: await lib.canonicalHash(identifier) },
      agent: {
        identifier: { type: 'did', value: `${principalDid(origin)}:agents:${agent.grantId}` },
        public_key_ref: agentKeyRef(origin, which),
      },
      scope: {
        type: 'accept_terms',
        vocabulary: 'consenti/clauses/commerce/v0.1',
        counterparties: [new URL(origin).host],
        terms_classes: ['*'],
        max_value: { amount: agent.maxValue, currency: 'USD' },
        // Generous on purpose: the running total lives for the life of the
        // process, and a presenter may run the demo many times.
        aggregate_cap: { amount: '5000.00', currency: 'USD', period: 'P30D' },
        requires_approval_above: { amount: agent.maxValue, currency: 'USD' },
        payment_accounts: [`${x402.NETWORK}:${ACME_WALLET}`],
        asset_valuation: [{ asset: x402.ASSET_CAIP19, currency: 'USD', rate: '1' }],
        // Proposed (Signature Routing v0.1 draft): where this principal sends
        // an agreement its agent may not accept alone, and who signs.
        escalation: {
          route: 'signature',
          services: [{ type: 'blocksee', uri: blockseeApiBase }],
          signers: [{ commitment: 'sha256:' + lib.sha256Hex(signer.email.toLowerCase()) }],
        },
      },
      issued_at: bootTime.toISOString(),
      expires_at: new Date(bootTime.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
      revocation: { check_url: revocationUrl(origin) },
    }, principalKey.privateKey, `${principalDid(origin)}#key-1`);
    grants.set(cacheKey, credential);
    return credential;
  }

  // What the agent does before it signs anything (v0.3 §12): discover, fetch,
  // verify the hash, then test the terms against its own grant.
  async function evaluate(origin, which, { directory_url, action }) {
    const directory = await (await fetchRef(directory_url)).json();
    const entry = (directory.terms || []).find((t) =>
      t.applies_to?.actions?.includes(action) && t.applies_to?.acceptor_types?.includes('agent'));
    if (!entry) return { decision: 'halt', reason: 'No terms entry applies to this action for an agent acceptor.' };

    // Hash before trust: the publisher serves the canonical form, so the hash
    // of the bytes received must equal the advertised terms_hash.
    const termsText = await (await fetchRef(entry.terms_ref)).text();
    const computed = 'sha256:' + lib.sha256Hex(termsText);
    if (computed !== entry.terms_hash) {
      return { decision: 'halt', reason: 'terms_hash mismatch', advertised: entry.terms_hash, computed };
    }
    const terms = JSON.parse(termsText);
    const grant = await grantFor(origin, which);
    const scope = grant.scope;
    const value = lib.money(terms.pricing);
    const now = Date.now();
    const publisherId = directory.publisher.identifier.value;

    const checks = {
      terms_hash_verified: true,
      grant_in_force: now >= Date.parse(grant.issued_at) && now < Date.parse(grant.expires_at),
      counterparty_listed: scope.counterparties.includes('*') || scope.counterparties.includes(publisherId),
      within_max_value: terms.pricing.currency === scope.max_value.currency && value <= lib.money(scope.max_value),
      below_approval_threshold: value <= lib.money(scope.requires_approval_above),
      within_aggregate_cap: committed[which] + value <= lib.money(scope.aggregate_cap),
      prohibited_clauses: 'none listed in this grant',
    };
    const termsRef = {
      terms_hash: entry.terms_hash, terms_url: entry.terms_ref,
      terms_version: entry.terms_version, terms_title: entry.terms_title,
    };
    const base = {
      agent: agents[which].name, grant_ref: grantUrl(origin, which), publisher: directory.publisher,
      acceptance_endpoint: directory.acceptance_endpoint, terms_ref: termsRef,
      commitment_value: terms.pricing, max_value: scope.max_value, checks,
    };
    const inScope = checks.grant_in_force && checks.counterparty_listed && checks.within_max_value && checks.within_aggregate_cap;
    if (inScope && checks.below_approval_threshold) {
      return { ...base, decision: 'accept', authority_status: 'granted_only' };
    }
    // Outside the grant: the agent MUST NOT commit (v0.3 §7, exceeded_scope).
    // It routes to the agreements service its principal named in the grant.
    return {
      ...base,
      decision: 'route_for_signature',
      authority_status: 'exceeded_scope',
      mode: 'human_acceptance',
      service: scope.escalation.services[0],
      reason: !checks.within_max_value
        ? `Price ${terms.pricing.amount} ${terms.pricing.currency} exceeds this grant's max_value ${scope.max_value.amount}.`
        : 'The terms fall outside this grant.',
    };
  }

  // Build and sign the acceptance record. Order matters (v0.3 §12): build,
  // hash with `authority` excluded, sign that hash, then attach `authority`.
  async function accept(origin, which, { terms_ref, publisher }) {
    const v = await lib.verifier();
    const grant = await grantFor(origin, which);
    const now = new Date().toISOString();
    const record = {
      protocol_version: 'consenti/v0.1',
      agreement_id: lib.ulid(),
      created_at: now,
      publisher,
      acceptor: {
        acceptor_type: 'agent',
        identifier: grant.agent.identifier,
        display_name: agents[which].name,
        accepted_at: now,
      },
      terms_ref,
      acceptance_method: 'agent_protocol',
      jurisdiction: { governing_law: 'US-CA', legal_basis: ['UETA-14', 'ESIGN-7001'] },
      anchoring: null,
      signatures: null,
      canonicalization: {
        method: 'RFC8785', hash_algorithm: 'SHA-256',
        excluded_fields: ['anchoring', 'signatures', 'authority'],
      },
    };
    const agreementHash = v.computeAgreementHash(record);
    record.signatures = [{
      signer: 'acceptor', algorithm: 'ES256', public_key_ref: agentKeyRef(origin, which),
      signature: lib.signText(agents[which].key.privateKey, agreementHash), signed_at: now,
    }];
    record.authority = {
      status: 'granted_only',
      grant: {
        source_type: 'consenti_native', ref: grantUrl(origin, which),
        grant_hash: await lib.canonicalHash(grant), composite_with: null,
      },
    };
    return { record, agreement_hash: 'sha256:' + agreementHash };
  }

  // The request an agent sends when it routes instead of accepting.
  async function signatureRequest(origin, which, { terms_ref, reason }) {
    const grant = await grantFor(origin, which);
    return {
      type: 'consenti/signature-request/v0.1',
      terms_ref,
      mode: 'human_acceptance',
      service: grant.scope.escalation.services[0],
      signers: [{ name: signer.name, email: signer.email }],
      routed_by: {
        agent: grant.agent.identifier,
        grant: { source_type: 'consenti_native', ref: grantUrl(origin, which), grant_hash: await lib.canonicalHash(grant) },
        authority_status: 'exceeded_scope',
        reason,
      },
    };
  }

  // One purchase settles once. The purchase is identified by the agreement and
  // the payment's place in it, and it keeps one nonce salt. Asking again
  // returns the payload already signed. If that has expired, it is signed again
  // with the same salt, so the nonce is the same and a token contract would
  // accept only one of the two (binding v0.3 draft, §2). A new salt would give a
  // new nonce, and both payments could settle.
  function pay(origin, which, request) {
    const { payment_required, agreement_hash, payment_seq = 0 } = request;
    const key = `${agreement_hash}|${payment_seq}`;
    const { amount, asset, network, payTo } = payment_required.accepts[0];
    const offer = JSON.stringify({ amount, asset, network, payTo });
    let purchase = payments.get(key);
    if (purchase && purchase.offer !== offer) {
      throw Object.assign(new Error('A payment for this purchase is already signed for a different offer.'), { status: 409 });
    }
    if (!purchase) {
      purchase = { offer, nonceSalt: lib.b64u(crypto.randomBytes(16)), last: null, counted: false };
      payments.set(key, purchase);
    }
    // Chained without an await in between, so two calls at once share a payload.
    const previous = purchase.last || Promise.resolve(null);
    purchase.last = previous.catch(() => null).then((payload) =>
      payload && Number(payload.payload.authorization.validBefore) > Date.now() / 1000
        ? payload
        : signPayment(origin, which, request, purchase.nonceSalt)
    ).then((payload) => {
      // Once per purchase, however many times it is signed.
      if (!purchase.counted) { purchase.counted = true; committed[which] += x402.fromAtomic(amount); }
      return payload;
    });
    return purchase.last;
  }

  // Build the x402 PaymentPayload with the Consenti extension (binding §2.2).
  // The ERC-3009 nonce commits to the agreement and to its authority
  // evidence; the wallet signature is
  // simulated.
  async function signPayment(origin, which, { payment_required, record, agreement_hash, payment_seq = 0 }, nonceSalt) {
    const offered = payment_required.accepts[0];
    const ext = payment_required.extensions.consenti;
    if (ext.info.terms_ref.terms_hash !== record.terms_ref.terms_hash) {
      throw new Error('PaymentRequired names different terms from the ones accepted; the acceptance does not carry over.');
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const authorityCommitment = record.authority ? await lib.canonicalHash(record.authority) : x402.NO_AUTHORITY;
    const info = { ...ext.info, acceptance: record, agreement_hash, authority_commitment: authorityCommitment, payment_seq, nonce_salt: nonceSalt };
    if (record.authority?.grant) info.grant = record.authority.grant;
    return {
      x402Version: 2,
      resource: payment_required.resource,
      accepted: offered,
      payload: {
        signature: 'SIMULATED: no wallet key in this demo',
        authorization: {
          from: ACME_WALLET, to: offered.payTo, value: offered.amount,
          validAfter: String(nowSec - 5), validBefore: String(nowSec + offered.maxTimeoutSeconds),
          nonce: x402.deriveNonce(agreement_hash, authorityCommitment, nonceSalt, payment_seq),
        },
      },
      extensions: { consenti: { info, schema: ext.schema } },
    };
  }

  async function didDocument(origin) {
    const did = principalDid(origin);
    const method = (id, jwk) => ({ id: `${did}#${id}`, type: 'JsonWebKey2020', controller: did, publicKeyJwk: jwk });
    return {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: did,
      verificationMethod: [
        method('key-1', principalKey.jwk),
        method('agent-full', agents.full.key.jwk),
        method('agent-limited', agents.limited.key.jwk),
      ],
    };
  }

  // Signed and regenerated on every request, so `updated_at` means "accurate
  // as of now" (v0.3 Appendix A.2). Nothing is revoked in the demo.
  async function revocationList(origin) {
    // Field names follow schemas/revocation-list-v0.2.json in the protocol
    // repository; the reference verifier reports any other shape as unknown.
    return lib.signObject({
      protocol_version: 'consenti/authorization/v0.2',
      updated_at: new Date().toISOString(),
      revoked: [],
    }, principalKey.privateKey, `${principalDid(origin)}#key-1`);
  }

  // Returns a response descriptor, or null when the path is not Acme's.
  async function handle({ method, pathname, origin, body }) {
    if (!pathname.startsWith('/acme/')) return null;
    const which = body && agents[body.agent] ? body.agent : null;
    const needAgent = () => { if (!which) throw Object.assign(new Error('agent must be "full" or "limited"'), { status: 400 }); };

    if (method === 'GET' && pathname === '/acme/did.json') return { status: 200, body: await didDocument(origin) };
    if (method === 'GET' && pathname === '/acme/.well-known/delegations/revoked.json') return { status: 200, body: await revocationList(origin) };
    const grantMatch = pathname.match(/^\/acme\/\.well-known\/grants\/([a-z-]+)\.json$/);
    if (method === 'GET' && grantMatch) {
      const key = Object.keys(agents).find((k) => agents[k].grantId === grantMatch[1]);
      return key ? { status: 200, body: await grantFor(origin, key) } : { status: 404, body: { error: 'unknown_grant' } };
    }
    if (method === 'POST' && pathname === '/acme/agent/evaluate') { needAgent(); return { status: 200, body: await evaluate(origin, which, body) }; }
    if (method === 'POST' && pathname === '/acme/agent/accept') { needAgent(); return { status: 200, body: await accept(origin, which, body) }; }
    if (method === 'POST' && pathname === '/acme/agent/signature-request') { needAgent(); return { status: 200, body: await signatureRequest(origin, which, body) }; }
    if (method === 'POST' && pathname === '/acme/agent/pay') { needAgent(); return { status: 200, body: await pay(origin, which, body) }; }
    return { status: 404, body: { error: 'not_found' } };
  }

  return { handle, ACME_WALLET };
}

module.exports = { createAcme, ACME_WALLET };
