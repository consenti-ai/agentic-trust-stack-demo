// Seller-side authority check for an agent's acceptance record.
//
// This follows the Level 1A procedure in "Consenti Authority to Accept Terms
// v0.3" (draft) for one authority source, the Consenti native credential. It
// is demo code written against the draft, not the reference verifier: the
// published @consenti-ai/verifier package does not yet export Level 1A.
//
// Each step returns pass, fail or unknown, as the draft requires. The window
// ends at the seller's own clock, because no trusted time exists before
// settlement or anchoring; a later verifier would rerun this against one.

const lib = require('./lib');

const REVOCATION_FRESHNESS_MS = 300 * 1000;

function createAuthorityChecker({ fetchRef, scheme }) {
  async function resolveKey(publicKeyRef) {
    const [did, fragment] = String(publicKeyRef).split('#');
    if (!did.startsWith('did:web:') || !fragment) return null;
    const doc = await (await fetchRef(lib.didToUrl(did, scheme()))).json();
    const method = (doc.verificationMethod || []).find((m) => m.id === publicKeyRef);
    return method ? method.publicKeyJwk : null;
  }

  // record: the acceptance record. commitment: { value, currency, counterparty }.
  async function check(record, commitment) {
    const steps = {};
    const notes = {};
    const authority = record.authority || {};
    const ref = authority.grant || {};
    let grant = null;

    // 1. Verify the grant: fetched from a location the principal controls,
    //    hash matches what the record committed to, principal's signature holds.
    try {
      if (ref.source_type !== 'consenti_native') throw new Error(`source_type ${ref.source_type} is not accepted here`);
      grant = await (await fetchRef(ref.ref)).json();
      const principalDid = grant.principal.identifier.value;
      if (!ref.ref.startsWith(lib.didBaseUrl(principalDid, scheme()))) throw new Error('grant is not served from a location the principal controls');
      if ((await lib.canonicalHash(grant)) !== ref.grant_hash) throw new Error('grant_hash does not match the fetched grant');
      if (grant.signature.public_key_ref.split('#')[0] !== principalDid) throw new Error('signing key is not a verification method of the principal DID');
      const principalJwk = await resolveKey(grant.signature.public_key_ref);
      if (!principalJwk || !(await lib.verifyObject(grant, principalJwk))) throw new Error('principal signature on the grant is invalid');
      steps.grant = 'pass';
    } catch (err) {
      steps.grant = 'fail';
      notes.grant = err.message;
      return finish(steps, notes, null);
    }

    // 2-3. Commitment window and validity. Asserted time to the seller's clock.
    const windowStart = Date.parse(record.acceptor.accepted_at);
    const windowEnd = Date.now();
    steps.validity = Date.parse(grant.issued_at) <= windowStart && Date.parse(grant.expires_at) > windowEnd ? 'pass' : 'fail';
    if (windowStart > windowEnd + 60000) { steps.validity = 'fail'; notes.validity = 'accepted_at is in the future'; }

    // 4. Revocation over the window, from the principal's signed list.
    try {
      const list = await (await fetchRef(grant.revocation.check_url)).json();
      const principalJwk = await resolveKey(grant.signature.public_key_ref);
      if (!(await lib.verifyObject(list, principalJwk))) throw new Error('revocation list signature is invalid');
      if (windowEnd - Date.parse(list.updated_at) > REVOCATION_FRESHNESS_MS) throw new Error('revocation list is not fresh');
      const hit = (list.revoked || []).find((r) => r.delegation_id === grant.delegation_id);
      steps.revocation = hit ? 'fail' : 'pass';
      if (hit) notes.revocation = `revoked at ${hit.revoked_at}`;
    } catch (err) {
      steps.revocation = 'unknown';
      notes.revocation = err.message;
    }

    // 5. Bind the agreement signature to the grant: the record must be signed
    //    by the agent key the grant names. Verified with the reference verifier.
    try {
      const v = await lib.verifier();
      const sig = (record.signatures || []).find((s) => s.signer === 'acceptor');
      if (!sig || sig.public_key_ref !== grant.agent.public_key_ref) throw new Error('record is not signed by the agent key named in the grant');
      const agentJwk = await resolveKey(sig.public_key_ref);
      const result = await v.verify(record, {
        level: v.VerificationLevel.FULL,
        keyResolver: async () => globalThis.crypto.subtle.importKey('jwk', agentJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']),
      });
      if (result.signaturesVerified !== true) throw new Error(result.errors.join('; ') || 'signature not verified');
      steps.signature_binding = 'pass';
    } catch (err) {
      steps.signature_binding = 'fail';
      notes.signature_binding = err.message;
    }

    // 6. Scope: the commitment against accept_terms.
    const scope = grant.scope;
    const problems = [];
    if (!(scope.counterparties.includes('*') || scope.counterparties.includes(commitment.counterparty))) problems.push('counterparty not listed');
    if (commitment.currency !== scope.max_value.currency || commitment.value > lib.money(scope.max_value)) problems.push('value exceeds max_value');
    if (scope.requires_approval_above && commitment.value > lib.money(scope.requires_approval_above) && !authority.approval) problems.push('approval required above threshold and none attached');
    if (problems.length) {
      steps.scope = 'fail';
      notes.scope = problems.join('; ');
    } else if (!scope.terms_classes.includes('*') || (scope.prohibited_clauses || []).length) {
      // No clause vocabulary is published yet, so class and clause limits
      // cannot be evaluated. The draft says to report unknown, not pass.
      steps.scope = 'unknown';
      notes.scope = `clause vocabulary ${scope.vocabulary} is not recognised`;
    } else {
      steps.scope = 'pass';
      notes.scope = 'terms_classes is "*" and no clauses are prohibited, so no vocabulary lookup was needed';
    }

    // 7. Approval: none required below the grant's threshold.
    steps.approval = authority.approval ? 'unknown' : 'not_required';
    // 8. Anchor: does not exist yet at this point; a later verifier checks it.
    steps.anchor = 'not_yet_anchored';

    return finish(steps, notes, grant);
  }

  function finish(steps, notes, grant) {
    const values = Object.values(steps).filter((s) => !['not_required', 'not_yet_anchored'].includes(s));
    const result = values.includes('fail') ? 'invalid' : values.includes('unknown') ? 'unknown' : 'valid';
    return { result, steps, notes, grant, checked_at: new Date().toISOString() };
  }

  return { check, resolveKey };
}

module.exports = { createAuthorityChecker };
