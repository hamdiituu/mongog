CREATE TABLE saved_items_v4 (
  id              TEXT PRIMARY KEY NOT NULL,
  name            TEXT NOT NULL,
  item_type       TEXT NOT NULL CHECK(item_type IN ('query','documents','tab','note')),
  folder_id       TEXT REFERENCES saved_folders(id) ON DELETE CASCADE,
  connection_id   TEXT REFERENCES connection_profiles(id) ON DELETE SET NULL,
  database_name   TEXT,
  collection_name TEXT,
  tags_json       TEXT NOT NULL DEFAULT '[]',
  payload_json    TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

INSERT INTO saved_items_v4 SELECT * FROM saved_items;
DROP TABLE saved_items;
ALTER TABLE saved_items_v4 RENAME TO saved_items;

CREATE INDEX idx_saved_items_connection
  ON saved_items(connection_id, folder_id);
CREATE INDEX idx_saved_items_type ON saved_items(item_type);
