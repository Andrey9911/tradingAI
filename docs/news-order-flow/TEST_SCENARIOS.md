# Сценарии тестирования

`npm run test:news-order-flow` — синтетические исходные посты и Bybit market fixtures. `npm run test:order-flow` — имеющиеся regression cases. `npm run audit:news-order-flow` — локальный нагрузочный benchmark, без сети. Для общего suite Node 24: `node --test test/*.test.mjs` с dummy secret values в изолированном окружении, не с реальным .env.

| Группа | Проверено / ожидание |
|---|---|
| Новости | ФРС, CPI above/below, ETF approval/rejection/rumor, hack, Solana outage, listing/delisting, unlock, commentary, no keyword, negation, dual language, ambiguous ticker, stale, edit and exact repost. Высокий score не равен direction. См. `newsOrderFlowRules.test.mjs`, правила и веса отдельно |
| MTProto | ID выбранного канала, одно подключение/пара handlers, missing session, cursor only after success, reorder, edits, duplicate, checkpoint failure, overflow/recovery, FloodWait, client replacement, stale history, stop, 10/50/100/500; no fake news posted |
| Order Flow | 3 physical sockets, lease reuse, L2/price gap, actual warmup trade anchor, sustained absorption and dominance/exhaustion, low activity, price impact, failed breakout, confirmed level, invalidation, pre-news suppression, cooldown with observed baseline, hard cap with no baseline, storage error and final flush |
| Integration | Real normalized Telegram update via fake client → `classifyNews` → journal → shared pool/monitor → existing detector → owner notifier → no duplicated alerts → hard cap → POI stays active → stop all resources. Separate exact native signal path uses fake Bybit and actual AIService with stubbed response; verifies raw original text in research context only when authorized, strict response, zero paid/news calls, one spot ticker, no signal persistence. Unauthorized source/unsupported asset/invalid AI format must yield no model or unavailable |
| Fault injection | Simulated loss/disconnect, malformed/out-of-order frames, no data is not quiet, failed socket acquisition retry, journal corruption, pending retry/restart, queue limit, timeout cancellation, safe local store write failure, no duplicate on aborted/late results |
| Performance | Burst test 10/50/100/500 plus mock 50×50 full-depth flow; measurements are simulated, not evidence of live exchange or Telegram SLA |

Tests do not fabricate endpoint availability, risk-model accuracy, latency to live channels, production behavior or soak results. Tests not executed separately are identified in KNOWN_ISSUES/FINAL_REPORT.
