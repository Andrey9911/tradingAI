# План и выполненные этапы

| Приоритет | Работа | Состояние после локальной реализации |
|---|---|---|
| P0 | Фактическая карта Telegram, API, ключевые слова/приоритет, Footprint, LLM | VERIFIED по исходнику и mock fixtures |
| P1 | Событийный adapter, контекстные правила, три контракта, существующий collector, уровни и уведомления | VERIFIED offline, live не проверен |
| P1 | Нативный анализ текущим CEX и AIService | VERIFIED synthetic; production Telegram→LLM BLOCKED без scoped rights. Не включён из index |
| P2 | durable cursor/admission, queue cap + per-hour/day budget, ownership, retries, cooldown, fatal cap | VERIFIED offline; multi-process, real reconnect и process-crash end-to-end не подтверждены |
| P3 | Ограниченный журнал реакций рынка (без текста Telegram) | VERIFIED temporary-file tests; статистическая калибровка и история доходности NOT_IMPLEMENTED |

Работа шла в три независимых направления (collector, classifier, shared flow) и общей интеграции. Не менялись Supabase-схема, торговый механизм, модели, main, legacy tools. Реальная эксплуатация возможна только после отдельного controlled smoke test: авторизованный источник → один update → три подписки → локальные события → private alert → stop, проверка cleanup и реальные задержки.
