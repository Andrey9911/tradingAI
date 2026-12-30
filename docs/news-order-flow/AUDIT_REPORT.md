# News & Order Flow Intelligence Engine — аудит

База: `testing-and-analysis-of-posts`, [bbf0213aba62a1728434671c222e7ca6d669bc44](https://github.com/Andrey9911/tradingAI/commit/bbf0213aba62a1728434671c222e7ca6d669bc44). Голова ветки проверена; изолированная копия, без изменения локального компьютера пользователя; незакоммиченные локальные данные не использованы. `main` не изменялся. Документация: [Notion — указатель](https://app.notion.com/p/436d62de3a27817284f3d726f7c5485e), компоненты 2, 3, 7, 8, 11, 12; `docs/SYSTEM_ARCHITECTURE.md` исторический снимок, `docs/ORDER_FLOW_ATTRIBUTION.md` и `OPEN_POSITION_MONITOR.md` рабочая ветка. В базе нет `AGENTS.md` и `system_prompt.md`; есть `system_promt.md` с заголовком analytic_tenders и общими ESM-правилами. Проверены репозиторные skills `telegram-client`, `telegram-news-search`, `openrouter-free-models`, `openrouter-ai-service`. Код имеет приоритет над устаревшими описаниями.

## P0: подтвержденные проблемы

| Компонент | Что подтвердили по коду/fixture | Решение |
|---|---|---|
| Telegram | Старый research/history polling не даёт событийной доставки, 5 последних совпадений; отдельные исторические потребители | Один текущий persistent GramJS client, NewMessage/EditedMessage, ограниченная сверка и durable cursor |
| Фильтр | `sec` совпадает с `second`; смешанный регистр теряет триггер SEC, lowercasing адреса портит Base58 | Отдельный контекстный классификатор с правилами, negation, rumor, scope, проверяемыми порогами, Zod |
| Priorities | Одинаковые совпадения у одобрения, отказа, предположения; нет независимой оценки значимости | Классификация факта/гипотезы и направления отдельно, настраиваемые веса |
| Single socket | Старый module singleton: следующий `startFootprint` остановит предыдущую подписку | Factory на базе существующего сборщика; server pool per symbol и leases, POI/News не мешают |
| Flow quality | Warm-up special BT/RPI портит priceStart; baseline сравнивался через gap | Исключение special из anchor, проверка непрерывности windows; воспроизводимые тесты |
| Native signal | Первичный `runUserSignalAnalysis` не передаёт `researchContext` в основной verdict, вызывает ещё независимый сбор Telegram и `analyzeSignalNews`. `getCurrentPrice`, `get24hChange`, `get24hVolume` отдельно запрашивают один тикер | Опциональный background entrypoint: тот же AIService/TA, третий аргумент researchContext, одна spot котировка, без дополнительных scraper/news API и без `createSignal` |
| AI status | Некорректный verdict мог стать WAIT в обычной ветке | Только новый strict-mode принимает известные verdict/risk, Zod; при ошибке UNAVAILABLE, без торгового действия; старые вызовы не переписаны |
| Legacy compliance | `researchPipelineService` отправляет raw посты в LLM, сохраняет `crypto_news` и логирует filteredPosts. Не проверены права всех авторов | Новый opt-in worker не запускает старый фоновый research; production LLM по Telegram-контенту **BLOCKED**. Ручные старые пути отмечены отдельно, не менялись без согласования |

Подробно: [Telegram](TELEGRAM_AUDIT.md), [Keyword rules](KEYWORD_RULES.md), [Flow](FLOW_AUDIT.md). Не подтверждённые в живом окружении проблемы не представлены как production инциденты.

## Ограничения правил Telegram

[API Terms §1.5](https://core.telegram.org/api/terms) и [Content Licensing, Large Language Models and AI](https://telegram.org/tos/content-licensing) ограничивают использование Telegram-данных для ИИ; для исключения требуется конкретное согласие всех соответствующих участников. Наличие канала в watchlist не доказывает разрешение его автора. Новый read-only сборщик ограничен выбранными каналами, локальной детерминированной обработкой и кратким окном recovery. Не маскирует клиента, не подменяет online/read, не размещает/не редактирует сообщений, не сканирует чужие чаты. Существующий пользовательский аккаунт не использовался, никаких операций на бирже. Для live включения оператор должен убедиться в разрешённости обработки конкретного источника. AI-интеграция проверена на синтетическом контенте; для реальных источников нужен отдельно подтверждённый scoped policy, не глобальная настройка/самозаявление в посте.
