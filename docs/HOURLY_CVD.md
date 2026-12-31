# Hourly cumulative volume delta in token verdicts

## Contract
One last fully closed UTC hour `[startMs, endMs)`, captured at analysis start and never replaced with an open candle. CVD starts at zero at that hour's boundary: `buy-sell` in base-asset units, and `deltaRatio = CVD/(buy+sell)` when the total is positive. This is the change in CVD over an hour, not a cumulative lifetime series or inferred buy/sell from candle color. Spot and USDT linear perpetual are independent.

Primary Bybit: reuse the existing spot recent-trades page (official limit 60); read linear recent trades (limit 1000). Request exact closed H1 base volume for each listed product; reconcile decimal sum of deduplicated public trades inside the hour with candle volume. A mismatch, invalid/missing row, instrument identity mismatch, expired hour or network error is unavailable, not zero. Exact volume reconciliation is deliberately conservative; rapidly trading instruments normally exceed the recent-trades limit. Bybit spot and linear are not replaced with each other. Include all public taker-side executions reported by this REST endpoint; this is distinct from the L2 Order Flow collector's exclusion of special events. Do not equate these observations with complete exchange-global flow.

For supported exact native cross-venue mappings only, when either Bybit side is unavailable, request BOTH public Binance closed H1 candles (spot and USDT-M perpetual) with identical boundaries. Taker buy base volume is explicitly provided in the kline, sell = total - buy. Every value is labeled Binance in the separate `reference` object, not used as a replacement Bybit number. No arbitrary ticker/contract mapping; DEX-only and DEX-discovery paths do not assert CVD identity. Set `CVD_BINANCE_REFERENCE_ENABLED=false` to disable these public reference calls. No key, account registration, purchase, or order access. Validated successful same-hour paired reference is cached in memory; partial/failed pair cached 30 seconds; bounded at 128 entries. No new persistent websocket. No page-following or retries of rate-limited requests. Each request phase bounded to ~5 seconds; cancellation prevents later model calls.

## AI integration
`runUserSignalAnalysis` computes `hourlyCvd` after existing market inputs and passes it to the existing AIService. No changes to the Zod output schema, verdict vocabulary, JSON keys, Telegram format or routing structure. Prompt conditions: compare same venue/hour only; normalized direction and pressure; price/volume/RSI/EMA/levels, OI Funding L/S as separate context unless timestamp alignment is proven; CVD cannot identify opening/closing positions or prove absorption. Missing data is not zero. Existing 5-second Order Flow remains distinct, no cross-venue conflation. Output token cap 8192 instead of 50000 (strict background remains 4096 and 2 attempts). Input addition is bounded structured summaries, no raw added trades, no extra LLM calls. The separate pending routing-v2 patch uses the same output caps; if integrating both, preserve the routing-v2 handling and this prompt change.

## Docs
- Bybit recent trades: https://bybit-exchange.github.io/docs/v5/market/recent-trade
- Bybit candles: https://bybit-exchange.github.io/docs/v5/market/kline
- Binance spot candles: https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/market
- Binance USD-M candles: https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data

## Offline tests
`npm run test:hourly-cvd` (dummy environment variables if needed; no external model/market calls). Tests cover signed delta, precision, zero, incomplete pages, data identity, invalid/partial rows, reference source, cache, cancellation, route and actual AIService+Zod with mocked transport; the native news analyzer exercises the same signal composer entrypoint without Telegram account or DB.
