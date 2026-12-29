# agentic-trust-stack-demo

A buying agent purchases API access from a selling agent. Terms come first, the buyer's authority decides whether its agent may accept alone or must send the agreement to people for signature, and payment over x402 is tied to the agreement that was accepted.

Under UETA § 14 and ESIGN, a contract formed by an electronic agent already binds its principal. The demo is about the evidence: which terms applied, who accepted them, whether the agent was allowed to, and which payment was made under them.

## The two paths

| | Path A: agent has authority | Path B: route for human signature |
|---|---|---|
| Buyer's grant | Covers commitments up to $100 | Covers commitments up to $25 |
| Price | $60 | $60 |
| Who accepts | The agent, with a signed acceptance record | A person, by signing at Blocksee |
| Seller's gate | Opens on a verified acceptance | Stays closed (`409 signatures_pending`) until both parties sign |
| Blocksee's part | Seals the acceptance record's hash | Runs the signing, then seals the acceptance record's hash |
| Payment | x402, bound to the agreement | x402, bound to the agreement |

## What each layer does, and what is real

| Layer | In this demo | Status |
|---|---|---|
| Secret Network | The server checks its own SecretVM attestation with `secretvm-verify` | Live on SecretVM; reported as unavailable when run locally |
| Consenti Discovery v0.1 | Terms directory, canonical terms document addressed by hash, 409 gate, acceptance endpoint | Live |
| Consenti Authority to Accept Terms v0.3 | The agent's grant (native credential), signed acceptance record, seller-side Level 1A check | Live demo code written against the draft. Not the reference verifier, which does not export Level 1A yet |
| Consenti Signature Routing v0.1 | Signature request, 202 pending, gate held closed, human acceptance record | Live demo code for a draft proposal |
| Certisyn | The server checks Certisyn's own SecretVM attestation | Live. Certisyn does not verify this transaction's claims; that integration does not exist yet |
| Blocksee | Human signing (Path B) and a hash-only seal of every acceptance record, anchored on Sepolia | Live against Blocksee staging |
| Consenti x402 Binding v0.2 | PaymentRequired and PaymentPayload with the `consenti` extension, acceptance levels, nonce derived from the agreement hash and the authority evidence, seller check before settlement | Live demo code for a draft proposal |
| x402 settlement | The USDC transfer | **Simulated.** No wallet signs and nothing is broadcast |

The run summary at the end of the page is written by the page from the results of the run. It is not a Certisyn attestation.

## Run it

```
cd consenti-server
npm ci
BLOCKSEE_API_KEY=bsk_your_staging_key node server.js
# open http://localhost:4090/demo.html
```

On a Mac the key is read from the `blocksee-staging` Claude Desktop connection if the variable is not set.

Path B emails real signing links: one to the owner party (`BLOCKSEE_OWNER_EMAIL`, default forsteric@gmail.com) and one to the buyer's signer (`DEMO_BUYER_SIGNER_EMAIL`, default eric@blocksee.co). Change them to inboxes you control if you are not the maintainer. Both people must sign for the run to continue.

Each path has its own link: `/demo.html?path=A` shows only the autonomous path and `/demo.html?path=B` only the human-signature path. `/demo.html` offers both.

Each run charges the Blocksee account: one seal on Path A; one agreement and one seal on Path B.

### Test

```
cd consenti-server
npm test
```

Runs both paths, and several refusals, against a mock of Blocksee's REST API, then the payment retry tests. Nothing is sent to Blocksee.

`node test/payment-retry.js` runs the retry tests alone: concurrent payments, duplicate and lost responses, and a raised payment counter.

## Lost responses and retries

One agreement here is one purchase, and it settles once. This follows the retry rule drafted for x402 Binding v0.3.

- **Buyer.** `/acme/agent/pay` signs one payload per purchase and returns the same one if asked again. After a lost response, send that payload again. If it has expired, the buyer signs again with the same salt, so the nonce does not change and a token contract would accept only one of the two.
- **Seller.** Payment attempts for one agreement are handled one at a time. If the agreement is already paid, the answer is `200` with the original settlement and `PAYMENT-RESPONSE`. `submitted_payment` says whether the payment just sent is the one that settled (`already_settled`) or was left unsettled (`not_settled`).

## Layout

```
consenti-server/
  server.js      the seller: discovery, gate, acceptance endpoint, signature routing, x402
  acme.js        the buyer: Acme's keys, grants, revocation list and agents, under /acme
  authority.js   seller-side authority check (Authority v0.3, Level 1A, native credential)
  x402.js        x402 Binding v0.2 helpers; simulated settlement
  blocksee.js    Blocksee REST client: agreements for signature, hash-only seals
  pdf.js         renders the terms as a PDF that carries the Consenti terms hash
  lib.js         canonical hashing (via @consenti-ai/verifier), ES256, did:web
  test/e2e.js    end-to-end test with a mock Blocksee API
  test/payment-retry.js  one purchase settles once: retries, lost responses, concurrency
demo.html        the demo page
```

Buyer and seller share one process for the demo. They talk to each other only over HTTP: the seller fetches Acme's DID document, grant and revocation list from the `/acme` URLs as any verifier would.

## Limits to know before presenting

- Keys are generated at start-up and state is in memory. A restart loses agreements, payments and signed payloads, and issues new grants, so the once-only rule for payments does not hold across a restart.
- Simulated settlement always succeeds at once. The case where a settlement's outcome is unknown is not modelled.
- The sample terms are not reviewed by counsel.
- On Path B, Blocksee vouches that each person signed (`attested_by: service`). The signer's own key does not sign the record. Under Authority v0.3 a verifier would report that approval as server-attested.
- A Blocksee seal appears under Sealed Documents as a filename and a hash. Blocksee has no view that lists acceptances with their agent, terms and authority status.
- The seal uses Blocksee's hash-only endpoint (`POST /api/v1/verifications/seal` with a JSON body). If the Blocksee environment you point at predates that endpoint, the seal fails and the page says so; the rest of the run continues.
- The x402 Binding, Signature Routing and Authority documents are drafts. This code implements proposed text.
