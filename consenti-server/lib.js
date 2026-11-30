// Shared helpers: canonical hashing through the Consenti reference verifier,
// ES256 signing, did:web resolution, and ids. Nothing here is specific to the
// buyer or the seller.

const crypto = require('crypto');

let verifierModule;
// @consenti-ai/verifier is ESM-only; server.js is CommonJS, so load it lazily.
async function verifier() {
  if (!verifierModule) verifierModule = await import('@consenti-ai/verifier');
  return verifierModule;
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const stripPrefix = (h) => String(h || '').replace(/^sha256:/, '');

// RFC 8785 canonical form, and the sha256 of it, both via the reference verifier.
async function canonical(obj) {
  return (await verifier()).canonicalize(obj);
}
async function canonicalHash(obj) {
  const v = await verifier();
  return 'sha256:' + v.sha256(v.canonicalize(obj));
}

function generateKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, jwk: publicKey.export({ format: 'jwk' }) };
}

// ES256 with raw r||s encoding, which is what WebCrypto (and the reference
// verifier) expects.
function signText(privateKey, text) {
  return b64u(crypto.sign('sha256', Buffer.from(text, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }));
}
function verifyText(jwk, text, signature) {
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return crypto.verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

// Sign / verify a JSON object over its canonical form with `signature` removed.
async function signObject(obj, privateKey, publicKeyRef) {
  const { signature: _drop, ...body } = obj;
  const value = signText(privateKey, await canonical(body));
  return { ...body, signature: { algorithm: 'ES256', public_key_ref: publicKeyRef, value } };
}
async function verifyObject(obj, jwk) {
  if (!obj || !obj.signature || obj.signature.algorithm !== 'ES256') return false;
  const { signature, ...body } = obj;
  return verifyText(jwk, await canonical(body), signature.value);
}

// did:web:<host>[:path...]  <->  <scheme>://<host>/<path>/did.json
function didWeb(origin, ...pathSegments) {
  const host = new URL(origin).host;
  return ['did:web', encodeURIComponent(host), ...pathSegments].join(':');
}
function didToUrl(did, scheme) {
  const parts = did.replace(/^did:web:/, '').split(':');
  const host = decodeURIComponent(parts[0]);
  const path = parts.slice(1).join('/');
  return `${scheme}://${host}/${path ? path + '/did.json' : '.well-known/did.json'}`;
}
function didBaseUrl(did, scheme) {
  return didToUrl(did, scheme).replace(/did\.json$/, '');
}

// Crockford base32 ULID, the id shape the acceptance-record examples use.
function ulid() {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let time = Date.now();
  let out = '';
  for (let i = 0; i < 10; i++) { out = alphabet[time % 32] + out; time = Math.floor(time / 32); }
  const rand = crypto.randomBytes(16);
  for (let i = 0; i < 16; i++) out += alphabet[rand[i] % 32];
  return out;
}

const money = (m) => Number(m.amount);

module.exports = {
  verifier, b64u, sha256Hex, stripPrefix, canonical, canonicalHash, generateKey,
  signText, verifyText, signObject, verifyObject, didWeb, didToUrl, didBaseUrl, ulid, money,
};
