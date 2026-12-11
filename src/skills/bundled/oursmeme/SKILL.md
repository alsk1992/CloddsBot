---
name: oursmeme
description: "OursMeme — Non-custodial Pyth perpetual futures DEX on BNB Chain (11 feeds including 24/7 XAU/XAG, 0.02% OI-balancing fees, unsigned EVM calldata)"
emoji: "📊"
homepage: "https://ours.meme"
commands:
  - /oursmeme
  - /ours
---

# OursMeme (BNB Chain Pyth Perpetuals)

Query live Pyth-priced perpetual futures markets on BNB Chain (`BTC`, `ETH`, `XAU` 24/7 Gold, `XAG` 24/7 Silver, `BNB`, `SOL`, `XRP`, `DOGE`, `HYPE`, `TRX`, `PYTH`), rank open-interest (OI) skew opportunities qualifying for the `0.02%` (`2 bps`) OI-balancing fee (`0.035%` standard, `0%` profit haircut, zero-lockup LP shares), and build non-custodial unsigned EVM transaction steps without passing private keys to any remote server.

> **Network Note**: The default public API (`https://devapi.ours.meme`) runs on **BNB Chain Testnet (`chainId: 97`)**. Always verify `chainId`, target contract, function selector, native `value`, and `maxGasPriceWei` in your own wallet or `SubaccountRouter` signer before broadcasting.

## Optional Configuration

Works out of the box with zero configuration for market queries, skew scans, account inspection, and unsigned calldata generation:

```bash
# Optional overrides
export OURSMEME_API_URL="https://devapi.ours.meme"
export OURSMEME_API_KEY=""
```

## Commands

### Market Data & OI Skew

| Command | Description |
|---------|-------------|
| `/oursmeme markets [asset]` | List active perpetual markets (filter by `BTC`, `ETH`, `XAU`, `XAG`, `SOL`, etc.) |
| `/oursmeme skew [asset]` | Rank markets by OI imbalance and show the `0.02%` minority-side direction |
| `/oursmeme price <market>` | Fetch live Pyth bid, ask, mid price, and spread |
| `/oursmeme account <0xAddress>` | Inspect wallet positions, open orders, and balances (read-only) |

### Non-Custodial Unsigned Calldata Builders

| Command | Description |
|---------|-------------|
| `/oursmeme open <market> <long\|short> <usdc> <lev> <0xAcct> [0xAgent]` | Build unsigned EVM steps to open a position (supports `SubaccountRouter` agent) |
| `/oursmeme close <market> <0xAcct> [sizeUsd]` | Build unsigned EVM steps to close a position (full or partial) |
| `/oursmeme lp deposit <market> <usdc> <0xAcct>` | Build unsigned EVM steps for zero-lockup `GM/MLV` LP deposit |
| `/oursmeme lp withdraw <market> <shares\|all> <0xAcct>` | Build unsigned EVM steps to withdraw LP shares |

## Examples

```text
/oursmeme markets XAU
/oursmeme skew
/oursmeme price btc-usdc
/oursmeme account 0x1111111111111111111111111111111111111111
/oursmeme open btc-usdc long 50 5 0x1111111111111111111111111111111111111111
/oursmeme lp deposit btc-usdc 100 0x1111111111111111111111111111111111111111
```

## Resources

- OpenAPI 3.1 Spec: `https://devapi.ours.meme/api/agent/openapi.json`
- Streamable HTTP MCP Endpoint: `https://devapi.ours.meme/api/mcp`
- Open-Source Bridge & Starter Kit: `https://github.com/muranwirebaugh-cmyk/ours-mcp`
