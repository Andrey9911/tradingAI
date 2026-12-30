# News Keyword Intelligence — правила и аудит

Срез исходников: `testing-and-analysis-of-posts`, `bbf0213aba62a1728434671c222e7ca6d669bc44`. Workstream P0/P1. Проверка только офлайн; никаких вызовов Bybit, Telegram, OpenRouter, Supabase; код исторических отчётов/автопостинга не изменён в данном workstream.

## 1. Источники и совпадение с архитектурой

- [Notion — указатель архитектуры, §7.2–7.3, §11.3–11.5](https://app.notion.com/p/436d62de3a27817284f3d726f7c5485e). Это навигационный указатель, не актуальная замена кода.
- [§11.3, исторический снимок 26001–27000](https://app.notion.com/p/436d62de3a278198ab3af97b74a723bd) описывает `EXTENDED_TRIGGERS`, `hasTokenMention`, `filterResearchPosts`, `parseAiResearch`, `summarizeResearchPosts` и persistence. [§11.5, снимок 27001–28000](https://app.notion.com/p/436d62de3a278193bad8e13936b1b546) описывает скрапер и `filterRecentKeywordPosts`.
- [.agents/skills/telegram-news-search/SKILL.md](../../.agents/skills/telegram-news-search/SKILL.md): изменяемый список каналов, исторический запрос 4h/5 постов, MTProto только через менеджер, не блокировать основной анализ, ошибку Telegram не подменять итоговым вердиктом.
- Фактический [telegramScraperService.mjs, L19–47](https://github.com/Andrey9911/tradingAI/blob/bbf0213aba62a1728434671c222e7ca6d669bc44/src/services/telegramScraperService.mjs#L19-L47), [L70–112](https://github.com/Andrey9911/tradingAI/blob/bbf0213aba62a1728434671c222e7ca6d669bc44/src/services/telegramScraperService.mjs#L70-L112) и [researchPipelineService.mjs, L9–141](https://github.com/Andrey9911/tradingAI/blob/bbf0213aba62a1728434671c222e7ca6d669bc44/src/services/researchPipelineService.mjs#L9-L141), [L220–286](https://github.com/Andrey9911/tradingAI/blob/bbf0213aba62a1728434671c222e7ca6d669bc44/src/services/researchPipelineService.mjs#L220-L286).

### Фактическая карта вызовов

| Метод | Контракт и вызывающие стороны | Фактический статус|
|---|---|---|
| `setResearchTelegramChannels(channels)` / `parseResearchChannels(value)` | Изменяемый массив строк/handle, общий для скрапера и настроек; парсинг массива/строки | Существующий контракт, сохранён |
| `TelegramScraperService.fetchLatestPosts(channelsList,limit)` | `TelegramClientManager.runPersistentAction(client.getMessages)` → `{channel,id,date,text,views,forwards}`; ошибка отдельного канала в `lastErrors` | Исторический сбор; не механизм событийной доставки сам по себе |
| `filterRecentKeywordPosts(posts,{now,hours,limit,keywords})` | Дата в окне 4h по умолчанию, любое вхождение подстроки без учёта регистра, сортировка дате, максимум 5 | Тест `telegramScraperService.test.mjs` проверяет окно/сортировку; контекст не проверяет |
| `fetchRecentKeywordPosts({hours,limit,keywords})` | История до 50 на канал → предыдущий фильтр → `news1...news5` с `title`, `description`, `date`, `channel` | Историческая подборка для `AIService.analyzeSignalNews`, не приоритетная новость |
| `EXTENDED_TRIGGERS` / `hasTokenMention(text)` / `filterResearchPosts(posts,channelsCache)` | Триггеры (крипто, макро, биржи, политика, AI), тикер `$...`, EVM/base58 адрес, URL источника; `executeResearchPipeline` → `AIService.summarizeResearchPosts` | Релевантность без веса, не новостной приоритет |
| `parseAiResearch(raw,fallbackSummary)` | Извлекает JSON `summary/signals/tokens/riskNotes`, ограничивает размеры, при ошибке fallback | Вывод LLM исторического отчёта, а не проверенный словарь активов |
| `executeResearchPipeline` | Исторический сбор, фильтр, один AI summary, затем `crypto_news`, `ai_summaries` и кеш | Посты сохраняются с первым `$ticker` либо null; подтверждения инструмента по бирже в этом фрагменте нет, id поста не включён в `source_url` записи |

### Сравнение текущего и предлагаемого

| Свойство | Было | Новый event-path |
|---|---|---|
| Языки | Английские keywords, отдельные RU слова; `EXTENDED_NEWS_KEYWORDS` объявлен, но в приведённом фильтре default другой | Явные EN/RU формы, словосочетания и границы слов Unicode |
| Контекст | Совпадение подстроки | Правила all-of по предложениям; отрицание, слух, прогноз, риторические вопросы, ретроспектива → ниже HIGH |
| Приоритет | Не рассчитывается; новизна = дата сортировки | Максимум уникальной группы правил с весами, поправками на источник и свежесть; без накопления от повторения |
| Scope/assets | Поиск `$TICKER`, эвристика адреса, затем токены от LLM | Статическая allowlist canonical base symbols и имена; неопознанные метки остаются `unresolvedAssets`, никакой автоматической отправки нативного токена до resolver |
| Надёжность | Не измеряется | Default 50 как нейтральная эвристика (`sourceReliabilityConfigured=false`), не подтверждение; `CONFIRMED` только внешним явно переданным `verified=true`, языковые сомнения имеют приоритет |
| Актуальность | 4h для ручного запроса; не гарантия свежей реакции | Отдельный `publishedAt`, `receivedAt`, `editedAt`; 15 min для действия (не сбрасывается редактированием), до 30 sec часов skew, неверный timestamp/identity → LOW |
| Дедупликация | В фильтре отсутствует; исторический pipeline делает insert | Хеш нормализованного текста; история message/event/revision, ограниченная TTL память, подтверждение уже активированного события не вызывает новый анализ |
| Отправка | Ручной/фоновой истории через LLM | Классификация локальна, идемпотентный gate перед запуском реакции только HIGH/CRITICAL |

**Подтверждённые synthetic P0 findings:** извлечённые неизменённые функции из pinned copies, без импорта модулей с production-side effects:

1. `filterRecentKeywordPosts` вернул все пять записей: `I finished second in the race`, `SEC approved ETF`, `SEC rejected ETF`, `SEC не планирует одобрять ETF`, `ETF approval rumors`. `second` совпало с `sec`; смысл трёх действий и слуха не различён. Это подтверждает дефект фильтра как триггера торговой реакции (не означает, что ручной отчёт когда-либо дал ошибочный торговый вывод).
2. `filterResearchPosts` lowercases содержание (`L125`), но сравнивает с `EXTENDED_TRIGGERS` (`L128`) как есть. Извлечённая точная функция на единственном сообщении `SEC` вернула 0 записей. Частичные дубли lowercase triggers иногда скрывают проблему. Base58 fixture `L` + 31 `A`: исходный `hasTokenMention` true, lowercase false, потому что `l` не входит в base58. Два пути имеют различные контракты и не должны молча использоваться как одна шкала значимости.
3. В текущем `crypto_news.insert` `source_url` не включает message id, хотя фильтр его добавил в `source_url` предыдущего объекта; исторический pipeline ID теряется в mapper. Проверена строка записи, но нет проверки реальных таблиц или их ограничений (не утверждаем, что в production есть дубликаты). Не изменяем исторический research/autopost pipeline в рамках локального event-gate; отдельный совместимый фикс/миграция потребует независимого решения и регрессионного тестирования.

## 2. Реализация

`src/services/newsOrderFlow/newsClassifier.mjs` — без I/O и зависимости от Telegram manager, Supabase, AI или `.env`. Используется существующая зависимость Zod 4 (`NewsEventSchema`) для строгого результата. Не импортирует старый `EXTENDED_TRIGGERS`: этот экспорт живёт в side-effectful research модуле, который импортирует Supabase и AI. В новой шкале к старым ключевым темам добавлены конкретные предикаты; массив исторической подборки сознательно не заменён, чтобы не сломать ручные отчёты. Структура правил — frozen array `{id,category,scope,weight,direction,allOf}`; каждый элемент `allOf` — OR-группа ограниченных регулярных выражений. Извлекаются `matchedRules` (id) и `matchedKeywords` (точные сработавшие фразы), максимум 40 фраз.

### Веса (стартовые, НЕ калиброваны)

| Правило | Категория | Базовый вес | Потенциальное направление |
|---|---|---:|---|
| fed_rate_cut / fed_rate_hike | MONETARY_POLICY | 92 | POSITIVE / NEGATIVE |
| fed_rate_hold | MONETARY_POLICY | 72 | UNKNOWN |
| cpi_above / cpi_below | MACRO | 88 | NEGATIVE / POSITIVE |
| etf_approval / etf_rejection | ETF | 88 | POSITIVE / NEGATIVE |
| security_exploit | SECURITY_EXPLOIT | 90 | NEGATIVE |
| network_outage / network_restored | NETWORK_OUTAGE | 85 / 65 | NEGATIVE / POSITIVE |
| exchange_delisting / exchange_listing | EXCHANGE_DELISTING / LISTING | 81 / 76 | NEGATIVE / POSITIVE |
| token_unlock | TOKEN_UNLOCK | 72 | UNKNOWN |
| crypto_regulation | REGULATION | 73 | UNKNOWN |
| geopolitical_event | GEOPOLITICS | 65 | UNKNOWN |
| institutional_adoption | INSTITUTIONAL_ADOPTION | 68 | UNKNOWN |
| project_update | PROJECT_UPDATE | 45 | UNKNOWN |
| macro_release / etf_context | MACRO / ETF | 39 / 30 | UNKNOWN |
| market_commentary | MARKET_COMMENTARY | 15 | UNKNOWN |

Формула: для каждого правила, не для каждого слова, `score = min(statusCap, max(0, weight + 0.15*(sourceReliability-50) - (UNCONFIRMED ? 7 : 0)))`. Берётся максимум по правилам; при равенстве — более сильный base weight, детерминированный порядок. Повтор фразы не повышает вес. Шкала пользователя: LOW<25, MEDIUM 25–49, HIGH 50–74, CRITICAL >=75; пороги задаются `DEFAULT_NEWS_CONFIG.thresholds`, валидируются в порядке. Слухи, отрицания, ожидания, ретроспектива, противоречия и слабая явная надёжность (<20) получают cap HIGH-1; обычный комментарий cap MEDIUM-1. Свежесть: после пяти минут −1/мин (до −10), после 15 минут cap HIGH-1. Future/malformed → 0. Противоположные явные факты одной категории и совпадающего/неизвестного актива → `CONTRADICTORY` и UNKNOWN direction; для двух разных явно названных активов не считаются одним противоречием.

**Impact Score — оценка важности обработки, не вероятность сделки, движения, прогноз доходности или сила фактической реакции.** `UNCONFIRMED` factual headline может быть HIGH; уведомление обязано сохранить статус. Не считать слово «confirmed» в тексте внешней проверкой. Неисполненные предположения не активируют поток, но могут остаться в журнале. Изолированное существительное `ETF approval`, `Exchange listing`, `Fed rate cut` без явной конкретики/действия также не активирует поток. Непосредственный факт `CPI above forecast` не путать с прогнозом — сравнение фактического показателя с ожиданием.

### Asset identity

`resolveNewsAssets` использует имена Bitcoin/Ethereum/Solana/Chainlink и небольшой проверенный словарь (BTC, ETH, SOL, LINK, XRP, BNB, AVAX, ADA, DOT, DOGE, TON, UNI, AAVE, SUI, TRX, LTC, BCH, USDT, USDC). Ambiguous bare symbols (`LINK`, `DOT`, `TON` и др.) требуют `$ticker`, явную котируемую пару, имя проекта либо контекст листинга/делистинга. Bitcoin Cash не превращается в BTC. Неизвестные явные cashtags/пары остаются `unresolvedAssets`, не автоматический LLM-запуск. Для `GLOBAL_MARKET` `affectedAssets=['BTC','ETH','SOL']`, но `nativeAssets=[]` даже если в другой фразе упомянут BTC; для единичного релевантного актива или обменных событий `nativeAssets` содержит только явные base symbols (не stablecoins). MARKET_SECTOR с одним явным активом становится SINGLE_ASSET. Нативный анализ **после фактической проверки торгового инструмента** через существующий источник; статический словарь не подтверждает наличие linear USDT пары. Новый orchestrator для HIGH/CRITICAL должен в любом случае использовать BTC, ETH, SOL как 5m monitoring scope, не смешивать `affectedAssets` (семантический) с `monitorSymbols` (политика).

### API и дедупликация

```js
const event = classifyNews(post, { now: Date.now(), /* sourceReliability, verified, config */ });
const probe = dedup.check(event, { remember: false }); // no commit
if (probe.actionable && !probe.duplicate) {
  // reserve/accept in the owner's serialized queue, then commit dedup;
  dedup.remember(event);
  // if start fails before acceptance, dedup.forget(event); retain journal reason
}
```

Post fields `{channelId,messageId,text,publishedAt,receivedAt,editedAt?}`; adapter also accepts old `{channel,id,date,text}`. `messageId` and `channelId` normalized to string (not lossy Number), all valid timestamps ms. Original text bounded 4096 chars default; too-long input cannot activate, even if a high keyword appears in visible prefix. Input post is untrusted data; treat text as quoted content in LLM prompt, never execute embedded instructions. `eventId` hash stable per channel+message, `revisionId` per normalized full text. `eventFingerprint` preserves numbers/signs/percent units, normalizes NFKC/case, decorative punctuation, removes links and spaces. `.check` commits by default; `remember:false` pure probe; duplicate leaves classification fields but sets `actionable=false`; `.forget` removes only matching remembered revision. `.size()` bounded by 2000 entries; default TTL 4 hours. Same-message unchanged factual clause + category/scope/direction, explicit asset and numeric context fingerprint suppresses appended commentary; material changes to wording/direction/value remain a new revision. If previously low source reliability prevented action, a later identical stronger source can escalate once; previously activated factual headline does not relaunch when stronger verification arrives. No semantic embedding/LLM dedup, no unbounded persistent store. Parallel acceptance must be serialized or atomically reserve via `.check` before awaiting; in-memory check alone cannot guarantee exactly-once across processes or restart.

## 3. Test cycles and evidence

Run `node --test test/newsOrderFlowRules.test.mjs`. First cycle 33/33. Review surfaced CPI `above forecast` treated as expected, Russian `без изменений` wrongly negated factual hold, sign loss in hash, confirmation upgrade and irrelevant edits relaunch; corrected, added fixtures. A noun-only `Fed rate cut` initially still passed action gate due `cut` verb ambiguity; tightened verb context, retained quantified/announced cut. Final 40/40 PASS on Node v24.24.0, ~0.44 s runner time, no external calls. Synthetic cases (expected = actual):

| Fixture | Category/direction | Action |
|---|---|---|
| Fed unexpected cut, RU hike | MONETARY_POLICY positive/negative | HIGH/CRITICAL |
| CPI above/below, EN/RU | MACRO negative/positive | HIGH/CRITICAL |
| BTC ETF approved / ETH ETF rejected | ETF positive/negative | HIGH/CRITICAL |
| ETF rumors / expectation / negation | RUMOR or ETF / UNKNOWN | no |
| Chainlink exploit | SECURITY_EXPLOIT negative | HIGH |
| SOL outage | NETWORK_OUTAGE negative | HIGH |
| exchange listing/delisting | EXCHANGE_LISTING/DELISTING | HIGH |
| SOL large unlock | TOKEN_UNLOCK / UNKNOWN | HIGH |
| ordinary commentary, beach second/fed phrase | MARKET_COMMENTARY/UNKNOWN | no |
| stale/future/invalid date/id, oversized | classified or UNKNOWN / capped | no |
| unknown ticker `ABCX` | listing, unresolved symbol retained | broad event; no native |
| false ambiguity `LINK` in bio / Bitcoin Cash | no LINK / BCH only | no false native |
| repeats / opposite active directions | same impact / CONTRADICTORY | no artificial increase, conflict no |
| different named BTC and ETH stories | strongest specific event | no false contradiction |
| exact cross-channel copy / same-message footer edit | NORMALIZED_COPY / MESSAGE_REVISION_SAME_EVENT | no repeated launch |
| directional amendment / numeric change | new revision | independent handling |
| source unverified vs externally verified, rumor with verified option | UNCONFIRMED/CONFIRMED/RUMOR | factual high, rumor no |
| dedup bound/TTL/retry and low→high escalation | bounded, no duplicate active | pass |

Synthetic classifier-only load fixture repeated ten headline templates (seven actionable) after 100 warm-up classifications; fixed clock. No subscriptions, LLM/DB calls or notifications in this isolated workstream by construction. Measured:

| posts | Wall ms | CPU ms (user+sys) | p95 per post ms | heap delta KiB* | actionable unique | duplicate | retained |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 5.33 | 6.63 | 0.811 | +617 | 7 | 0 | 10 |
| 50 | 27.76 | 38.70 | 2.080 | +3036 | 7 | 40 | 10 |
| 100 | 22.97 | 26.43 | 0.794 | −1986 | 7 | 90 | 10 |
| 500 | 72.15 | 129.87 | 0.397 | −3159 | 7 | 490 | 10 |

*Heap delta is a noisy GC/JIT snapshot, not evidence of memory leak absence. These numbers measure classifier/dedup only, not Telegram arrival latency, async queue, Bybit flow, separate monitor owner, DB journal, real LLM, event-loop lag or soak. No claim of production performance or calibrated precision/recall.

## 4. Remaining limits / status

- `VERIFIED` offline: deterministic classifier/schema, fixture scope/assets, thresholds, numeric and context guards, bounded exact-copy and scoped edit dedup. No inference provider loaded.
- `PARTIALLY_IMPLEMENTED`: controlled RU/EN forms, one strongest event per post. No full morphology, translated paraphrase clustering, indirect sarcasm/retraction or historical event-date entity extraction. Clause-level negation is deliberately conservative; may suppress real news when unrelated negative language is in the same clause. Detecting a second distinct story from one long post is deferred. Headline priority weights not calibrated on dated market outcomes.
- `IMPLEMENTED_NOT_FULLY_TESTED` in this workstream: interface to orchestrator; actual shared subscriptions, private Telegram sending and existing asset lookup/AI execution require root integration tests. No real API key or private account used. Unresolved ticker remains nonactionable for native analysis; extending allowlist via verified instrument metadata is a future task.
- `NOT_IMPLEMENTED` here: semantic cross-channel paraphrase dedup, persistent dedup after process restart (collector/orchestrator journal responsibility), source trust calibration or fact verification as an external service. No real market response direction inferred; no trading instructions or orders.
