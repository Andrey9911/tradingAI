# Результаты циклов

Node 24.24.0, installed dependencies from clean baseline, dummy-only env. Тесты через настоящие JS-модули и mock gateways, с временными файлами там, где проверяется локальное хранилище. Нет реального Telegram/Bybit/OpenRouter/Supabase трафика.

| Набор | PASS | FAIL | Статус |
|---|---:|---:|---|
| Baseline all tests | 135 | 3 | Исходная ветка, те же ошибки ниже |
| Keyword Intelligence | 40 | 0 | VERIFIED |
| Telegram collector + load | 17 | 0 | VERIFIED |
| Order Flow lifecycle/anomalies | 20 | 0 | VERIFIED |
| Full-depth load & virtual 60min | 5 | 0 | VERIFIED |
| Integration/independent review regression | 17 | 0 | VERIFIED |
| Targeted new tests | 99 | 0 | VERIFIED |
| Existing Order Flow | 68 | 0 | VERIFIED |
| Whole project including new tests | 234 | 3 | Same baseline failures, no new failing names |
| `npm run check` | — | 0 | Syntax passed |

Три исходных падения (проверены до и после):
- `test/extensionModels.test.mjs:32`: ожидает исключить `test/text-only:free`, реальный каталог допускает; ранее пользователь поменял фильтрацию image. Тест/политика требуют отдельной синхронизации, не исправлялись.
- `test/openPositionMonitor.test.mjs:109`: `reviewPositionWithFreeModels` выдаёт «ответ не прошёл проверку формата», исходный fixture не согласован с текущим контрактом/маршрутом. Не подтверждена причина реального provider 429; отдельно от новой задачи.
- `test/telegramSignalIngestionService.test.mjs:12`: `INIT` vs `INITUSDT`; пользователь ранее явно сказал, что `INIT` — задуманный формат. Не изменено.

Independent review defects with targeted regressions: terminal MTProto closure after queue pending; in-progress final store flush on stop; maximum Zod-valid response fits one bound Telegram message; insufficient market skips model; stuck analysis bounded shutdown; expired event ID admits new publication; closed candles exclude missing/partial hours. Pending journal recovery verified on temporary files; ADMITTED events on process restart do not rearm by design. Full chain verified 3 starts, no duplicate on repeated post, three significant event notifications, owner-only, hard cap releases ETH/SOL and retains BTC POI until owner stops. See tests for exact conditions. Real network and trading performance untested.

Clean application of preliminary exact source: 46/46 files matched, `npm run check` and 99/99 targeted tests passed; all-suite on clean copy again 234/237 with identical 3 baseline failures. After metadata-only journal enhancement repeated targeted integration 17/17.

Длительный synthetic lifecycle — PASS, 900.213 s, 898 cycles, 2694/2694 opens/closes, 0 residual sockets/errors (предшествующая стабильная версия; последние два исправления в flow покрыты regression tests и 60.007 s финальной версией). Реальная рыночная сеть не использовалась. 500 synthetic posts через настоящий локальный admission journal: 408.70 ms. Полный протокол в PERFORMANCE_REPORT.
