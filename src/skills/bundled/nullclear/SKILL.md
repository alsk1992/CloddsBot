---
name: nullclear
description: "7-chain pre-sign transaction firewall, EIP-712 permit & calldata decoder, proxy inspector, and honeypot consensus scanner"
command: nullclear
emoji: "🛡️"
---

# NullClear — Pre-Sign Transaction Firewall & Decoder

Non-custodial pre-execution safety rail complementing `/audit` (GoPlus token scans) across **Base, Ethereum, Arbitrum, Optimism, Polygon, BSC, and Solana**.

## Setup

No API key or wallet connection is required for the free tier (10 calls/day/IP).

Optional environment variables:
```bash
export NULLCLEAR_API_KEY="nc_live_..."      # Prepaid Pass for higher limits
export NULLCLEAR_API_URL="https://api.nullclear.dev"  # Optional override
```

## Commands

```
/nullclear guard <chain> <to> <data> [--from 0x...] [--value 0x0]
/nullclear guard solana <base64-wire-tx>
/nullclear scan <chain> <address>
/nullclear inspect <chain> <address>
/nullclear decode <chain> <hex-calldata-or-revert>
/nullclear help
```

If `<chain>` is omitted on `scan` or `inspect`, EVM `0x...` addresses default to `base` and base58 addresses default to `solana`.

## Decision Logic

Check `recommendedAgentAction` before signing or broadcasting any transaction:
- `EXECUTE_SAFE` — Proceed (0% trap tax, no drainer approval or revert detected)
- `CAUTION_HIGH_RISK` — Warn user (elevated tax, unverified spender, or low liquidity)
- `ABORT_DRAINER_APPROVAL` — Hard abort (unlimited approval or risky Permit/Seaport signature)
- `ABORT_CRITICAL_TRAP` — Hard abort (honeypot, trap tax, or blacklisting logic)
- `ABORT_WILL_REVERT` — Hard abort (stateful simulation reverted)

## Examples

```
/nullclear guard base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 0x095ea7b3... --from 0x... --value 0x0
/nullclear scan base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
/nullclear inspect base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
/nullclear decode base 0x095ea7b3...
```
