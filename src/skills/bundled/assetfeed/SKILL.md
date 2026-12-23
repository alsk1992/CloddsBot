---
name: assetfeed
description: "Mentions and sentiment from public posts for crypto, stocks, ETFs, forex and commodities"
command: assetfeed
emoji: "📣"
gates:
  envs:
    - ASSETFEED_API_KEY
---

# AssetFeed

How much people write about an asset and in what tone, over the last 7 days by default. Useful as background information. Read-only: no prices, no orders.

## Commands

```
/assetfeed <asset> [class]     Mentions and Sentiment Index for one asset
/assetfeed market              Sentiment Index of the whole market
```

`class` is `crypto` (default), `stock`, `etf`, `forex` or `commodity`.

## Examples

```
/assetfeed BTC
/assetfeed AAPL stock
/assetfeed EUR-USD forex
/assetfeed market
```

## Reading the output

- **Mentions**: posts per day that mention the asset.
- With more than 31 days (`ASSETFEED_DAYS`), the table shows only the last 31 days and says so above it. The average of earlier days still uses the whole period.
- **Sentiment Index**: 0 is very bearish, 100 is very bullish. `n/a` means there is no value for that day.
- The data arrives with a delay. Report the dates shown and do not call the last one "today".
- This is crowd attention, not a trading signal.

## Setup

Set `ASSETFEED_API_KEY`.

Optional: `ASSETFEED_DAYS` sets how many days to show: 3, 7 (default), 14, 30, 90, 180 or 365. Some keys do not include more than 7 days; the skill then says so. API reference: https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=CloddsBot
