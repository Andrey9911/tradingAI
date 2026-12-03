# Signal queue persistence

`checkWaitingSignals` processes only explicit `WAITING` rows. Expiry (24 hours
from `created_at` by default) has priority, followed by POI invalidation, then
confirmation by movement from `entry_price`. LONG uses a price increase, SHORT
a decrease. A move of at least 5% confirms without AI; smaller moves retain
the existing AI verdict flow. These confirmations describe signal outcomes,
not permission to open a position at the new price.

Environment settings:

- `SIGNAL_WAITING_TTL_HOURS`: 24 by default.
- `SIGNAL_CONFIRMATION_MOVE_PCT`: 5 by default; must be positive.
- `SIGNAL_RECHECK_MINUTES`: 15 by default; applies to AI rechecks, not price,
  expiry or POI checks.

The signal repository stores cached rows and a durable write queue in
`data/signal-offline-store.json` (ignored by Git). Writes use temporary-file
replacement and operations are serialized within one process. A connection
probe is cached for 30 seconds, and failed working requests switch immediately
to offline mode. The next repository operation after that interval retries the
connection and replays queued writes in order. Replay identifies updates by
channel/message to tolerate duplicate ingestion and database-generated IDs.

Local mode covers signals only. It does not cache credentials, other Supabase
tables or Telegram sessions. Offline reads contain only previously cached or
locally created signals. Keep `data` on persistent storage when deploying.
This file store is intended for one application process per data directory.
Database validation and permission errors propagate instead of being hidden
as successful offline writes.
