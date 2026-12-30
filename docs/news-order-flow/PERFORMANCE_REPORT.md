# Performance — локальная симуляция

Node 24.24.0, cloud sandbox, `scripts/audit-news-order-flow.mjs`: 20% repeated significant event, 30% distinct significant, 50% commentary/rumor. Actual classifier and coordinator/monitor/pool, mock journal/storage/socket/market, no market frames in this admission-only run. Warm-up/JIT means first row slower. CPU is process CPU time, RSS delta includes allocator/GC and is not a leak measurement; lag is max monitorEventLoopDelay with 10ms resolution including scheduling, not latency of a network connection.

| Posts | Wall ms | p95 admission ms | CPU ms | RSS delta bytes | Loop max ms | Accepted / duplicate / ignored | Active physical sockets max / remaining | Level calls | LLM / notifications |
|---:|---:|---:|---:|---:|---:|---|---|---:|---|
| 10 | 80.57 | 60.515 | 84.78 | 655360 | 10.15 | 4 / 1 / 5 | 3 / 0 | 3 | 0 / 0 |
| 50 | 10.73 | 0.348 | 20.69 | 917504 | 10.174 | 16 / 9 / 25 | 3 / 0 | 3 | 0 / 0 |
| 100 | 28.99 | 0.602 | 37.10 | 4448256 | 12.231 | 31 / 19 / 50 | 3 / 0 | 3 | 0 / 0 |
| 500 | 85.96 | 0.491 | 127.99 | 5873664 | 12.657 | 151 / 99 / 250 | 3 / 0 | 3 | 0 / 0 |

Queues at end 0, journal mock unique keys at n=500: 401. No external API/DB; store appends 0 because no observed frames in this benchmark. Telegram ingest-only burst test 500 unique+100 duplicates ~164ms wall/182ms CPU (one history call, 501 mock checkpoint writes, 2 listeners/1 timer while active, 0 after). See [Telegram audit](TELEGRAM_AUDIT.md), [classifier performance](KEYWORD_RULES.md), [full-depth simulation](FLOW_AUDIT.md). Actual temporary-file integration and schema tested separately, not 500 disk writes benchmark. This admission-only run does not measure live network performance or long soak; separate lifecycle measurements are below.

## Реальный локальный journal (файлы во временной папке, no production)

Дополнительный `node scripts/audit-news-order-flow.mjs --disk`: действительные `claim`/`commit`, `fsync`, atomic rename, bounded records, прочие adapters mock. Число journal keys — сохранённые ключи, не количество файловых writes. Сетевая задержка не измеряется.

| Posts | Wall ms | p95 ms | CPU ms | Loop max ms | RSS Δ bytes | Keys | Opens / closes / remaining |
|---:|---:|---:|---:|---:|---:|---:|---|
| 10 | 129.94 | 94.562 | 133.31 | 22.43 | 1179648 | 9 | 3 / 3 / 0 |
| 50 | 71.66 | 4.935 | 73.36 | 11.125 | 2359296 | 41 | 3 / 3 / 0 |
| 100 | 72.93 | 1.979 | 84.81 | 10.748 | 5517312 | 81 | 3 / 3 / 0 |
| 500 | 408.70 | 2.472 | 397.67 | 12.567 | 7475200 | 401 | 3 / 3 / 0 |

При 500: 151 accepted, 99 duplicates, 250 ignored; очереди пусты; 3 mock level calls, 0 LLM/Supabase/market frame writes/notifications. Это реальные локальные файловые операции admission ledger, не тест 500 полных production Telegram checkpoints.

## Проверка жизненного цикла на чистой копии

`node --expose-gc scripts/soak-news-order-flow.mjs 60`: 60.007 реальных секунд, 60 циклов с виртуальным продвижением рыночного времени; действующий runtime factory + MockSocket и настоящие JS timers; 180 opens / 180 closes, 360 subscribe topics, максимум 3 физических сокета и 0 остающихся, 180 terminal callbacks, errors 0. Heap 14.02 MB начальный → 11.96 MB после forced GC; максимальный sampled heap 11.96 MB, RSS 53.87 MB, event-loop lag max 45.68 ms. Синтетическая нагрузка, без настоящего рыночного потока; отсутствие утечки в этих проверенных циклах не доказывает круглосуточную стабильность.

## Реальные 15 минут синтетического soak (PASS)

`node --expose-gc scripts/soak-news-order-flow.mjs 900` выполнен до завершения, **900.213 s wall-clock** (не виртуальные 15 минут). 898 циклов с настоящими таймерами, ускоренным market-эпизодом, MockSocket и общим пулом POI/news. 2694 opens / 2694 closes, 5388 subscribe topics, максимум 3 физических сокета, остаток 0, 2694 terminal callbacks, errors 0. Heap после forced GC at cycles 100/200/300/400/500/600/700/800: 11.97/12.13/12.15/12.16/12.16/12.19/12.19/12.19 MB; final 12.21 MB, initial 13.99 MB. RSS checkpoints ~53.86–55.56 MB; peak sampled 55.63 MB. Max event-loop lag 137.36 ms includes concurrent local test activity and scheduling; не SLA.

Важно: долгий soak стартовал на стабильной реализации до двух последних исправлений independent review (`stop()` ожидает уже начавшийся terminal flush; prune event-ID before duplicate check). Эти исправления покрыты отдельными regression cases, а финальная версия потока прошла отдельные 60.007 s mock lifecycle выше. Ни один soak не соединялся с реальными Bybit/Telegram API; 30/60 минут настоящего времени и полный production 24/7 не запускались. Не выдавать этот synthetic lifecycle proof за нагрузку реального 50×50 стакана; отдельный full-depth fixture выше.
