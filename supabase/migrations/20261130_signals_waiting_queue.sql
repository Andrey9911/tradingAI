DO $$
BEGIN
  CREATE TYPE signal_status AS ENUM (
    'ANALYZING',
    'WAITING',
    'CONFIRMED',
    'EXPIRED',
    'INVALIDATED'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  CREATE TYPE signal_direction AS ENUM ('long', 'short');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  symbol VARCHAR(20) NOT NULL,
  direction signal_direction NOT NULL,
  entry_price NUMERIC(20, 10) NOT NULL,
  poi_low NUMERIC(20, 10) NULL,
  poi_high NUMERIC(20, 10) NULL,
  status signal_status NOT NULL DEFAULT 'ANALYZING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_check_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (channel_id, message_id),
  CONSTRAINT chk_signals_poi_bounds CHECK (
    poi_low IS NULL OR poi_high IS NULL OR poi_low <= poi_high
  )
);

CREATE INDEX IF NOT EXISTS idx_signals_waiting_queue
  ON signals (next_check_at)
  WHERE status = 'WAITING';

CREATE OR REPLACE FUNCTION set_signals_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_signals_updated_at ON signals;
CREATE TRIGGER trg_signals_updated_at
BEFORE UPDATE ON signals
FOR EACH ROW
EXECUTE FUNCTION set_signals_updated_at();
