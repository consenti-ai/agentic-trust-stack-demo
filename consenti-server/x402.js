// Consenti x402 Binding v0.2 (draft): the pieces both sides need.
//
// Object and field names follow x402 v2 (PaymentRequired, PaymentPayload,
// SettlementResponse; extensions carried as { info, schema }). The binding
// itself is a draft proposal, so every rule here implements proposed text.
//
// SETTLEMENT IS SIMULATED. No wallet signs and nothing is broadcast. The nonce
// derivation, the acceptance levels and the seller check are real code; the
// transfer, the transaction hash and the "block time" are not.

const crypto = require('crypto');
const { stripPrefix, sha256Hex } = require('./lib');

const BINDING_ID = 'consenti/x402-binding/v0.2';
const CORE_ID = 'consenti/authority/v0.3';

// Base Sepolia and its USDC contract, as in the x402 v2 specification examples.
const NETWORK = 'eip155:84532';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_DECIMALS = 6;
const ASSET_CAIP19 = `${NETWORK}/erc20:${USDC}`;

// Binding §6:
//   nonce = SHA-256( binding id || agreement_hash || authority_commitment || nonce_salt || uint64_be(payment_seq) )
// agreement_hash and authority_commitment are raw 32 bytes; nonce_salt is at
// least 16 raw bytes. authority_commitment is the hash of the record's
// canonical `authority` object, which agreement_hash deliberately excludes;
// without it a settled payment would not fix the authority evidence. A record
// with no authority object (a human acceptance) uses 32 zero bytes.
const NO_AUTHORITY = 'sha256:' + '00'.repeat(32);
function deriveNonce(agreementHash, authorityCommitment, nonceSaltB64u, paymentSeq) {
  const hash = Buffer.from(stripPrefix(agreementHash), 'hex');
  const authority = Buffer.from(stripPrefix(authorityCommitment || NO_AUTHORITY), 'hex');
  const salt = Buffer.from(nonceSaltB64u || '', 'base64url');
  if (hash.length !== 32) throw new Error('agreement_hash must be 32 bytes');
  if (authority.length !== 32) throw new Error('authority_commitment must be 32 bytes');
  if (salt.length < 16) throw new Error('nonce_salt must be at least 16 bytes');
  const seq = Buffer.alloc(8);
  seq.writeBigUInt64BE(BigInt(paymentSeq));
  return '0x' + crypto.createHash('sha256').update(Buffer.concat([Buffer.from(BINDING_ID, 'utf8'), hash, authority, salt, seq])).digest('hex');
}

function toAtomic(amount) {
  const [whole, frac = ''] = String(amount).split('.');
  return (BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt((frac + '000000').slice(0, USDC_DECIMALS))).toString();
}
function fromAtomic(atomic) {
  return Number(BigInt(atomic)) / 10 ** USDC_DECIMALS;
}

// Binding §7.2: a token amount is compared with a fiat limit only through a
// declared valuation. Returns null when no entry covers the asset.
function valueInCurrency(atomic, assetValuation, currency) {
  const entry = (assetValuation || []).find((v) => v.asset.toLowerCase() === ASSET_CAIP19.toLowerCase() && v.currency === currency);
  return entry ? fromAtomic(atomic) * Number(entry.rate) : null;
}

function acceptancePolicy() {
  return {
    levels: [
      { up_to: { amount: '1.00', currency: 'USD' }, minimum_status: 'unauthorized' },
      { up_to: { amount: '10000.00', currency: 'USD' }, minimum_status: 'granted_only' },
      { minimum_status: 'authorized' },
    ],
    accepted_sources: ['consenti_native'],
    accept_unknown: [],
    asset_valuation: [{ asset: ASSET_CAIP19, currency: 'USD', rate: '1' }],
  };
}

const STATUS_RANK = { unauthorized: 0, granted_only: 1, authorized: 2 };
function requiredStatus(policy, valueUsd) {
  for (const level of policy.levels) {
    if (!level.up_to || valueUsd <= Number(level.up_to.amount)) return level.minimum_status;
  }
  return 'authorized';
}

function buildPaymentRequired({ resourceUrl, price, payTo, termsRef }) {
  return {
    x402Version: 2,
    error: 'PAYMENT-SIGNATURE header is required',
    resource: { url: resourceUrl, description: 'Blocksee Professional API access, one month', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: NETWORK,
      amount: toAtomic(price.amount),
      asset: USDC,
      payTo,
      maxTimeoutSeconds: 300,
      extra: { name: 'USDC', version: '2' },
    }],
    extensions: {
      consenti: {
        info: { binding: BINDING_ID, core: CORE_ID, terms_ref: termsRef, acceptance_policy: acceptancePolicy() },
        schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          required: ['binding', 'terms_ref'],
          properties: { binding: { const: BINDING_ID }, terms_ref: { type: 'object', required: ['terms_url', 'terms_hash'] } },
        },
      },
    },
  };
}

// Stand-in for a facilitator's settle call. Returns an x402 v2
// SettlementResponse whose transaction is a labelled placeholder.
function simulateSettlement(payload) {
  const auth = payload.payload.authorization;
  return {
    success: true,
    transaction: '0x' + sha256Hex('simulated-settlement:' + auth.nonce),
    network: payload.accepted.network,
    payer: auth.from,
    amount: auth.value,
  };
}

const encodeHeader = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
const decodeHeader = (value) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));

module.exports = {
  BINDING_ID, CORE_ID, NETWORK, USDC, ASSET_CAIP19, STATUS_RANK,
  deriveNonce, NO_AUTHORITY, toAtomic, fromAtomic, valueInCurrency, acceptancePolicy, requiredStatus,
  buildPaymentRequired, simulateSettlement, encodeHeader, decodeHeader,
};
