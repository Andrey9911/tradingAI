# Архитектура и контракты

Опциональный режим в `index.mjs`: `NEWS_ORDER_FLOW_ENABLED=true`, валидный OWNER_ID, уже существующая MTProto-сессия. При выключенной переменной существующие POI и background research работают как прежде. При включённом режиме старый автоматический research worker не стартует: избегаем двойного опроса и автоматической отправки постов в LLM. Ручные функции и signal ingestion не переопределены.

```text
Selected watched channels → existing shared TelegramClientManager
  NewMessage + EditedMessage / periodic bounded history reconciliation
    → serialized ingestion + durable cursor (digest only)
    → contextual rules + severity / freshness / asset resolution (Zod)
    → durable PENDING admission (normalized copy + message story)
    → shared Bybit flow pool [BTCUSDT ETHUSDT SOLUSDT] ↔ POI owner leases
    → commit ADMITTED → one local monitoring lifecycle per instrument
      → existing closed-second collector + footprint / L2 / replay / level context
      → observed only, adjacent windows, gate, owner Telegram notifier
      → normalized / hard-cap / manual stop → release only own leases
      → bounded raw Order Flow store + metadata-only reaction history
    → native analysis queue (disabled by default for Telegram; requires external verified content policy)
      → existing native signal entrypoint, public spot instrument identity
      → existing market metrics/AIService with research context + fresh same-symbol linear flow if available
      → strict Zod → private bot alert, no signal persistence or position/order operation
```

Data contracts: `NewsEventSchema`, normalized millisecond timestamps (published vs received vs edit), source reported as UNCONFIRMED unless independent verified policy, `impactScore` 0–100 is heuristic. Source reliability neutral default, not measured trust. Global news monitor BTC/ETH/SOL on 5m, seconds internal, high priority not certainty of price direction. `createSharedFlowPool` retains independent aggregate views and one physical stream per symbol, cap four incl existing POI other symbol. One owner is not allowed to kill another. Browser manual collection remains an explicitly separate browser runtime; server POI/news share pool. The shared store remains 16 MB and 4 sessions, so full simultaneous depth may evict older raw history; live collectors continue independently. No archive reconstruction across gaps. The history contains only hashes, timestamps and market metrics, and is bounded (100 sessions/7 days); no news text in disk state.

All market-level requests are public linear, 5m/15m/1H/4H closed bars (same `findPoiZones`), missing timeframes explicitly unavailable. Nearest zone does not imply interaction; observed crossings/touch/evidence only. No new trend-line solver. Normalization compares contiguous observed minute windows, buy/sell/total/delta/volatility/impact/L2 against actual pre-news baseline; no baseline → cannot declare normal, bounded hard cap 120 min. 15-minute raw stream rotations never imply continuous CVD. No paid news/RPC/LLM calls in default mode; no order endpoints. Production terms gate is intentionally closed for unverified sources.
