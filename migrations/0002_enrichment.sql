ALTER TABLE items ADD COLUMN site_name TEXT;

-- Rebuild tags to allow source = 'page' (tags published by the page itself).
CREATE TABLE tags_new (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai','user','page')),
  PRIMARY KEY (item_id, tag)
);
INSERT INTO tags_new (item_id, tag, source) SELECT item_id, tag, source FROM tags;
DROP TABLE tags;
ALTER TABLE tags_new RENAME TO tags;
CREATE INDEX tags_tag_idx ON tags (tag);
