// Blocksee REST calls: create an agreement for human signature, read its
// signature status, and seal a hash so it is anchored and listed in the
// account's Sealed Documents.
//
// Default is Blocksee STAGING, which anchors on Ethereum Sepolia. Production
// anchors on Ethereum mainnet, costs real ETH, and is for real customers. Set
// BLOCKSEE_API_BASE to https://api.blocksee.co only on purpose.
//
// POST /api/v1/agreements has no public docs; its multipart contract (file,
// title, parties, fields with x/y as page percentages) was found by trial.
// POST /api/v1/verifications/seal with a JSON body is the hash-only seal:
// { file_hash, name, file_type }. Each seal and each agreement is charged to
// the account's prepaid balance.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderAgreementPdf } = require('./pdf');
const lib = require('./lib');

const API_BASE = (process.env.BLOCKSEE_API_BASE || 'https://api-staging.blocksee.co').replace(/\/+$/, '');
const IS_PRODUCTION = API_BASE === 'https://api.blocksee.co';
const NETWORK = IS_PRODUCTION ? 'Ethereum mainnet' : 'Ethereum Sepolia testnet';
const CHAIN_ID = IS_PRODUCTION ? 'eip155:1' : 'eip155:11155111';

function loadApiKey() {
  if (process.env.BLOCKSEE_API_KEY) return process.env.BLOCKSEE_API_KEY;
  // On a Mac, reuse the key of the matching Claude Desktop connection:
  // "blocksee-staging" for staging, "blocksee" for production. Supports both
  // a literal header ("X-API-Key: bsk_...") and the env form
  // ("X-API-Key:${VAR}" with the key in the entry's env block).
  try {
    const configPath = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const entry = cfg.mcpServers?.[IS_PRODUCTION ? 'blocksee' : 'blocksee-staging'];
    const header = (entry?.args || []).find((a) => /^X-API-Key:/i.test(a));
    if (!header) return null;
    let value = header.replace(/^X-API-Key:\s*/i, '').trim();
    const ref = value.match(/^\$\{(\w+)\}$/);
    if (ref) value = entry.env?.[ref[1]] || '';
    return value || null;
  } catch {
    return null;
  }
}

const API_KEY = loadApiKey();

async function call(method, route, { json, form } = {}) {
  if (!API_KEY) throw new Error('No Blocksee API key (set BLOCKSEE_API_KEY, or configure the Claude Desktop connection).');
  const headers = { 'X-API-Key': API_KEY };
  let body;
  if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const response = await fetch(`${API_BASE}${route}`, { method, headers, body });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || `Blocksee returned HTTP ${response.status}`);
  return data;
}

// Renders the terms as a PDF that names the Consenti terms hash, and sends it
// for signature. Blocksee emails each party a signing link.
async function createAgreementForSignature({ title, recital, clauses, parties, termsRef }) {
  const { buffer, fields } = await renderAgreementPdf({ title, recital, clauses, parties, termsRef });
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), 'agreement.pdf');
  form.append('title', title);
  form.append('parties', JSON.stringify(parties));
  form.append('fields', JSON.stringify(fields));
  form.append('priority', 'HIGH');
  form.append('due_date', new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10));
  const agreement = await call('POST', '/api/v1/agreements', { form });
  return { agreement, rendering_hash: 'sha256:' + lib.sha256Hex(buffer) };
}

const getAgreement = (id) => call('GET', `/api/v1/agreements/${id}`);

// Hash-only seal: Blocksee records and anchors the hash and never sees the
// content. Passing an acceptance record's agreement_hash here is what makes
// an acceptance with no human signature show up in Blocksee.
const sealHash = (hash, name) => call('POST', '/api/v1/verifications/seal', {
  json: { file_hash: lib.stripPrefix(hash), name, file_type: 'application/json' },
});

// Stored seal: Blocksee hashes the uploaded file, keeps a copy the account
// owner can open or download, and anchors the file's hash. Blocksee accepts
// PDF, image, Word and Excel uploads here; text, Markdown and JSON are
// refused, which is why the receipt is a PDF.
function sealFile(buffer, name) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), name);
  return call('POST', '/api/v1/verifications/seal', { form });
}

// Public lookup; reports the Ethereum transaction once the anchor confirms.
async function verifyHash(hash) {
  const response = await fetch(`${API_BASE}/api/v1/verify/hash`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hash: lib.stripPrefix(hash) }),
  });
  return response.json().catch(() => ({}));
}

module.exports = { API_BASE, API_KEY, IS_PRODUCTION, NETWORK, CHAIN_ID, createAgreementForSignature, getAgreement, sealHash, sealFile, verifyHash };
