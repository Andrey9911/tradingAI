# News & Order Flow Intelligence Engine — итог

Патч подготовлен к `testing-and-analysis-of-posts` `bbf0213aba62a1728434671c222e7ca6d669bc44`, **не опубликован**. `main` untouched. Default off, no migration, no automatic trade. Подробный исходный разбор в [AUDIT_REPORT](AUDIT_REPORT.md), [EXISTING_METHODS_MAP](EXISTING_METHODS_MAP.md), [TELEGRAM_AUDIT](TELEGRAM_AUDIT.md), [KEYWORD_RULES](KEYWORD_RULES.md), [FLOW_AUDIT](FLOW_AUDIT.md), изменённая структура в [ARCHITECTURE](ARCHITECTURE.md). [WORK_LOG](WORK_LOG.md), [TEST_RESULTS](TEST_RESULTS.md), [PERFORMANCE_REPORT](PERFORMANCE_REPORT.md), [KNOWN_ISSUES](KNOWN_ISSUES.md) описывают каждый цикл и оставшиеся барьеры.

| Компонент | Статус |
|---|---|
| Аудит существующего Telegram, source selection, API/data flow | VERIFIED (source + synthetic) |
| NewMessage, EditedMessage, bounded recovery and cursor | VERIFIED offline; IMPLEMENTED_NOT_FULLY_TESTED live |
| Contextual bilingual classifier, score, canonical assets, dedup | VERIFIED for reproducible examples; no real threshold calibration |
| Shared BTC/ETH/SOL server footprint/POI pool | VERIFIED synthetic 3 physical sockets, no duplicate with server POI; browser manual source separate |
| Order Flow causal signals, levels and shutdown | VERIFIED synthetic, missing data stays UNKNOWN, bounded max 120min |
| Native signal analysis through AIService | VERIFIED synthetic with explicitly approved fake input; live Telegram content BLOCKED pending channel-specific permission |
| Notification delivery | VERIFIED mock owner API / event gate; real Telegram not sent |
| Durable local state, queue and reaction journal | VERIFIED temporary files; previously admitted sessions not automatically rearmed after restart |
| P3 empirically calibrated market reactions and false positives | NOT_IMPLEMENTED |
| Production round-the-clock operation | IMPLEMENTED_NOT_FULLY_TESTED; no live SLA or profit claim |

## Итоги тестирования

- 99/99 новых тестов; 68/68 прежних Order Flow. Общий suite 234/237, те же 3 исходных failures (baseline 135/138), 0 новых. Syntax check pass.
- 10/50/100/500 новостей: максимальная нагрузка 3 физические mock подписки, 0 остаточных. 500 synthetic posts с локальным durable admission journal: 408.7 ms; 151 accepted, 99 duplicates, 250 ignored.
- 15 минут настоящего времени: 898 ускоренных lifecycle cycles, 2694 открытия/закрытия mock-сокетов, 0 ошибок и остаточных сокетов; heap стабилен на checked intervals около 12.2 MB. Тест промежуточного стабильного flow, последние два независимых фикса проверены targeted tests и дополнительными 60 s финального flow. Реальный Bybit/Telegram не использован; это не подтверждение production SLA.

## Как безопасно проверить

1. Отдельная локальная тестовая ветка на основе `bbf0213`; проверить `git status`, `git apply --check` и применять только на чистой копии. Не сливать в main до smoke. Существующие .env и session files не переносить в тестовые артефакты.
2. `npm run test:news-order-flow`, `npm run test:order-flow`, `npm run check`. Общий `node --test test/*.test.mjs` имеет три pre-existing failures; сравнить с baseline. Синтетический benchmark: `npm run audit:news-order-flow`; для soak `node --expose-gc scripts/soak-news-order-flow.mjs 900` (15 настоящих минут; mock streams, no API).
3. Реальное включение только с разрешённым источником и уже существующей авторизованной MTProto-сессией: `NEWS_ORDER_FLOW_ENABLED=true`, корректный `OWNER_ID`, определённые watched channels. При недостающем OWNER_ID оба автоблока news не запускаются. Если новый режим включен, старый `RESEARCH_BACKGROUND_ENABLED` worker не запускается. Не добавлять ключи или запускать production на этапе тестов. При off обычные старые модули работают как прежде.
4. Сначала отдельный controlled test: источник с разрешением, одна реальная значимая публикация → отметка в журнале → 3 public Bybit linear symbols → 5m context, уведомление только при наблюдаемой аномалии. Не публиковать фейковые новости. Проверить owner chat, состояние и закрытие потоков, POI остается активным если владеет тем же символом. Провести smoke с публичными источниками в присутствии пользователя, фиксировать задержки и coverage. Отключение: убрать переменную или `false`, корректно завершить процесс и перезапустить; не удалять state files для повторного triggering.
5. Для AI с живым Telegram контентом сначала подтвердить конкретное право использования согласно [Telegram API Terms](https://core.telegram.org/api/terms) и [Content Licensing](https://telegram.org/tos/content-licensing). Нет общего переключателя, разрешающего любые каналы. Синтетическая интеграция native path проверена; можно использовать отдельный лицензированный источник при согласованной политике. Не использовать вывод как торговую рекомендацию/автоматический ордер.

## Изменённые файлы

- Entrypoint / config: `index.mjs`, `.gitignore`, `package.json`.
- Existing: `src/services/TelegramClientManager.mjs`, `bybitService.mjs`, `aiService.mjs`, `poiFlowMonitor.mjs`, `poiFlowLevels.mjs`, `orderFlowEventGate.mjs`, `src/composers/signals.mjs`, `extension/footprint/socket.mjs`, `extension/footprint/orderFlow/{collector,analytics}.mjs`.
- New `src/services/newsOrderFlow/`: `flowAnomalies`, `flowMonitor`, `flowPool`, `nativeNewsAnalysis`, `newsClassifier`, `newsCoordinator`, `newsEventJournal`, `newsReactionHistory`, `newsRuntime`, `newsTelegramNotifier`, `telegramIngestion`, `telegramProjectAdapter`, `telegramStateStore` (.mjs).
- Tests: `test/newsOrderFlow{Rules,Telegram,Flow,FlowPerformance,Integration}.test.mjs`. `scripts/audit-news-order-flow.mjs`, `scripts/soak-news-order-flow.mjs`. Документированный раздел `docs/news-order-flow/` (13 files).

## Следующие приоритеты

- Controlled live smoke event → stream → alert → disconnect, фактическое время получения, writer IO and coverage. Проверить rate limits на реальных разрешённых данных, не подменять отсутствие данных нулями.
- Отдельно проверить право на legacy research/AI pipeline и безопасное хранение StringSession/FloodWait координацию всех старых callers. Не использовать произвольные Telegram-посты для LLM.
- Калибровка порогов significance/anomaly and baseline с датированными независимыми рыночными данными; реплей разных новостей и контрпримеры, false positives/negatives. Проверить retention full-depth трёх символов и отдельный browser manual stream в согласованной архитектуре.
