-- Fixed-window ingest rate limit. The key is a salted hash of the client address, never the address.

CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
) WITHOUT ROWID;

CREATE INDEX rate_limits_by_window ON rate_limits (window_start);
