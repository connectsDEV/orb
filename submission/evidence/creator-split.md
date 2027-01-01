# Verify the creator split

On 30 December 2026, a buyer paid for certification of a Detention meeting, **not a vote**. One Stellar Testnet transaction paid the author **80,000 test stroops (0.008 test XLM)** and the artist **20,000 (0.002 test XLM)** atomically. The tally returned **0: no winning seat**. No real money changed hands. Free play does not repeat this payment. This case is separate from the [seven optional exercises](README.md).

## Transaction record

| Action | Ledger / application order | Stellar Testnet transaction |
|---|---|---|
| Upload | 6516771 | [211d989b18f005fd32f447d17c8447378b99001b434af7a17461cfc648346fac](https://stellar.expert/explorer/testnet/tx/211d989b18f005fd32f447d17c8447378b99001b434af7a17461cfc648346fac) |
| Deploy | 6516781 / 15 | [8ffa72da300bc64db96aa44e4848e8d8d0c11281f1d075c7c7385d998ed1c814](https://stellar.expert/explorer/testnet/tx/8ffa72da300bc64db96aa44e4848e8d8d0c11281f1d075c7c7385d998ed1c814) |
| Seal | 6517216 / 30 | [6cf8a82c9ea8e52746551470b232ccb22e85cbed89979a5a68ab06d49e575745](https://stellar.expert/explorer/testnet/tx/6cf8a82c9ea8e52746551470b232ccb22e85cbed89979a5a68ab06d49e575745) |
| Certify and split | 6517224 / 17 | [438258625c7d28188cf9aafd2297a6fbfd00cb198f919538a681f9e2c7aebf8f](https://stellar.expert/explorer/testnet/tx/438258625c7d28188cf9aafd2297a6fbfd00cb198f919538a681f9e2c7aebf8f) |

The upload comes from the original capture log. It is not in the signed receipt and the CLI does not replay it. Contract `CDBO2NUZCAIRGJXGODF2GB7RNA2KXDWZVZUC3UHNKXZE7FAQB36RDFEO` used Wasm SHA-256 `ef40b3c6d6dc5853ede522e8ab3d2e5f0ed3768d425e8ed56caba463bcabccaf`.

**Ledger evidence.** The seal at 05:49:02 UTC moved no principal and cost the host 79,072 test stroops. Certification at 05:49:42 UTC cost the buyer 23,629 in fees on top of 100,000 in principal. Operation 0, events 0–2 record the author transfer, artist transfer and certification, in order. Fees across all four transactions totaled 17,259,835 test stroops. Independent replay on 30 December corroborated deployment, seal, proof and transfers against Testnet history.

**Game observation.** An automated host ran the game. A separate automated browser guest controlled Rue. This was not a human trial. The guest’s commitment matched seat 1. Seats 1, 2, 3, 5, 6 and 7 locked before the game opened seat 4. That timing comes from the game, not ledger order. The proof checks the tally against the commitments, not identity or whole-match fairness. The host knows the votes. The demo uses an unaudited single-developer proof setup.

## Reproduce without keys

After dependency setup, compare both file hashes independently. Use the unpacked root below; in a full checkout substitute `submission/evidence` for `evidence`.

| Input | Expected SHA-256 |
|---|---|
| [Signed receipt](verdict.json) | `9669ab211918c3fce94ff954f9d2bb88624b2c575b892e35bf2c74524b65d508` |
| [Public release configuration](release.json) | `7244e76e264c09c03862e9192e52b4e398c30f2b32f48c416f3b2688fc12269c` |

```powershell
Get-FileHash -Algorithm SHA256 evidence/release.json,evidence/verdict.json
$env:BAGLE_RELEASE_CONFIG = (Resolve-Path evidence/release.json).Path
$pin = '9669ab211918c3fce94ff954f9d2bb88624b2c575b892e35bf2c74524b65d508'
$ctx = 'badf15f9bb464fe17e1818a453bea5d73b7359c1650189b8c05d87ece5fd0194'
node kit/cli.mjs verify evidence/verdict.json --sha256 $pin --context $ctx
node kit/cli.mjs verify evidence/verdict.json --sha256 $pin --context ('0' * 64)
```

Expect `Proof valid; ledger inclusion not checked` (exit 0), then `conflict` (exit 1) for the changed meeting context. Neither command contacts Stellar.

For a fresh read-only inclusion check, append `--rpc https://soroban-testnet.stellar.org` to the command with `$ctx`. `corroborated` (0) means the retained records match; `conflict` (1) means a mismatch. `unavailable` (2) can mean pruned history, reset or an unreachable endpoint. It is neither confirmation nor a failed payment. Never resend to fill a history gap.
