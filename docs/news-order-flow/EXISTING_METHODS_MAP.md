# Метод-карта

Имена и контракты актуальной рабочей ветки. Подробные исходные строки и тесты Telegram — [TELEGRAM_AUDIT](TELEGRAM_AUDIT.md), правила — [KEYWORD_RULES](KEYWORD_RULES.md), market — [FLOW_AUDIT](FLOW_AUDIT.md).

| Метод | Файл | Вход → результат; зависимость | Ошибка/ограничение; проверка |
|---|---|---|---|
| `initializePersistent`, `runPersistentAction`, `shutdownPersistent` | `src/services/TelegramClientManager.mjs` | callback→результат, один существующий user client, сериализация | Нет session / auth / disconnect / FloodWait, mock replacement tests |
| `listWatchedChannels`, `resolveWatchedChannelEntity` | `src/services/watchedChannelService.mjs` | выбранные channels → ID/handle/entity | Изменение username, mismatch → reject; watchedChannel tests |
| `fetchLatestPosts`, `fetchRecentKeywordPosts` | `src/services/telegramScraperService.mjs` | список/часы/лимит→posts | Старый polling/filter, оставлен для старых ручных сценариев; telegramScraperService tests |
| `executeResearchPipeline`,`startResearchWorker` | `src/services/researchPipelineService.mjs` | history→summary/cache/DB | Старый opt-in background не запускается в новом режиме; отдельный legacy blocker |
| `startFootprint`, `stopFootprint`, `footprintState` | `extension/footprint/socket.mjs` | symbol/interval→socket + snapshot, старый singleton wrapper | WS timeout / disconnect; existing footprint tests |
| `createFootprintStream`, `createFlowCollector`, `normalizeBybitMessage` | `extension/footprint/socket.mjs`, `extension/footprint/orderFlow/collector.mjs` | trade and book events→frames, dedup/coverage | invalid/wrong symbol/late → insufficient; existing and new tests |
| `summarizeWindow`, `analyzeAt`, `replayFrames`, `calculateFlowView` | `extension/footprint/orderFlow/analytics.mjs`, `extension/popup/flowWorker.mjs` | contiguous ordered frames→observed metrics/events | gap/low book quality, no attribution; regression + news anomalies |
| `closedCandles`, `findPoiZones`, `createPoiMarketData` | `src/services/poiFlowLevels.mjs` | closed Bybit linear OHLC→ATR/swing clusters/timeframe coverage | no data/stale → unknown; 4H/1D/1W default unchanged, new 5m/15m/1H/4H option |
| `createOrderFlowEventGate`, `createOrderFlowStore`, `compactFlowContext` | `src/services/orderFlowEventGate.mjs`, `src/services/orderFlowStore.mjs` | event throttle and validated raw frames→bounded history; fresh CEX compact features | quota, gap, stale, invalid JSON, model context null; existing tests |
| `getAssetType`, `runUserSignalAnalysis(ctx,ticker,description,direction,type,{newsAnalysis})` | `src/composers/signals.mjs` | native/contract→existing report; new no-direction background public branch | No spot data or malformed AI → unavailable; actual mocked entrypoint test |
| `getTechnicalAnalysis`, `getBtcCorrelation`, `getLiquidityLine` | `signals.mjs`, `bybitService.mjs` | CCXT spot OHLC / book; technicals/price levels/correlation | Missing/partial data; no new solver or claim of corrected old RSI formulas |
| `getInstrumentInfo`, `getTicker`, `getKlineHourlyData`, `getDerivativesContext`, `getFundingRateHistory`, `getRecentTrades` | `src/services/bybitService.mjs` | public Bybit inputs→spot/linear context | No data→explicit unavailable in new path; no private calls |
| `evaluateDiscoveredToken(input,status,researchContext,{signal,strict})`, `chatWithModelFallback`, `routeOpenRouter` | `aiService.mjs`, `modelRouting/transport.mjs` | same prompt path, strict JSON/Zod for new licensed route, cancellation, stored free model IDs | 429, truncation, invalid schema, network; strict result unavailable not fabricated WAIT; synthetic fixture + existing routing tests |

## Новые методы

`createProjectTelegramNewsIngestion`/`createTelegramNewsIngestion` → start/reconcile/stop/status and bounded revision checkpoint; `classifyNews`/`resolveNewsAssets`/`fingerprintNews` → typed deterministic event; `createNewsEventJournal` → pending/commit/retry; `createNewsCoordinator` → admission/flow & licensed queue; shared flow pool + monitor → owners, lifecycle, baseline, events; `createNewsReactionNotifier` → plain text owner alert; `createNewsReactionHistory` → metadata-only terminal sessions; `createNativeNewsAnalyzer` → verified exact spot and existing analysis; `createNewsRuntime` → startup/stop composition. See source JSDoc and four targeted test files.
