CREATE TABLE IF NOT EXISTS saved_folders (
  id              TEXT PRIMARY KEY NOT NULL,
  name            TEXT NOT NULL,
  connection_id   TEXT REFERENCES connection_profiles(id) ON DELETE SET NULL,
  parent_id       TEXT REFERENCES saved_folders(id) ON DELETE CASCADE,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_folders_connection
  ON saved_folders(connection_id, parent_id);

CREATE TABLE IF NOT EXISTS saved_items (
  id              TEXT PRIMARY KEY NOT NULL,
  name            TEXT NOT NULL,
  item_type       TEXT NOT NULL CHECK(item_type IN ('query','documents','tab')),
  folder_id       TEXT REFERENCES saved_folders(id) ON DELETE CASCADE,
  connection_id   TEXT REFERENCES connection_profiles(id) ON DELETE SET NULL,
  database_name   TEXT,
  collection_name TEXT,
  tags_json       TEXT NOT NULL DEFAULT '[]',
  payload_json    TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_items_connection
  ON saved_items(connection_id, folder_id);
CREATE INDEX IF NOT EXISTS idx_saved_items_type ON saved_items(item_type);
