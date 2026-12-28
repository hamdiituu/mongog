CREATE TABLE IF NOT EXISTS operation_audit (
  id                TEXT PRIMARY KEY NOT NULL,
  correlation_id    TEXT,
  started_at        INTEGER NOT NULL,
  completed_at      INTEGER,
  duration_ms       REAL,
  connection_id     TEXT,
  connection_name   TEXT NOT NULL,
  database_name     TEXT,
  collection_name   TEXT,
  category          TEXT NOT NULL,
  action            TEXT NOT NULL,
  origin            TEXT NOT NULL CHECK(origin IN ('user','background','system')),
  operation_class   TEXT NOT NULL CHECK(operation_class IN ('read','write','connection','background','admin')),
  status            TEXT NOT NULL CHECK(status IN ('running','success','error','cancelled','interrupted')),
  summary           TEXT NOT NULL,
  detail_json       TEXT,
  error_category    TEXT,
  error_message     TEXT,
  result_count      INTEGER,
  affected_count    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_audit_started ON operation_audit(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_connection ON operation_audit(connection_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_category ON operation_audit(category, action, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_status ON operation_audit(status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_correlation ON operation_audit(correlation_id);
