CREATE TABLE IF NOT EXISTS push_devices (
  uid TEXT NOT NULL,
  device_id TEXT NOT NULL,
  token_cipher TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (uid, device_id)
);

CREATE INDEX IF NOT EXISTS push_devices_updated_at ON push_devices(updated_at);

CREATE TABLE IF NOT EXISTS push_dispatches (
  message_id TEXT PRIMARY KEY,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL,
  attempted_at INTEGER NOT NULL,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS push_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
