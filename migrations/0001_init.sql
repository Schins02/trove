CREATE TABLE items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('link','image','note','quote','pdf')),
  url TEXT,
  title TEXT,
  summary TEXT,
  body TEXT,
  user_note TEXT,
  image_key TEXT,          -- R2 key of the uploaded file (image or PDF)
  colors TEXT,             -- JSON array of hex strings, NULL until extracted
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','enriched','failed')),
  created_at INTEGER NOT NULL,   -- ms since epoch
  updated_at INTEGER NOT NULL
);
CREATE INDEX items_created_idx ON items (created_at DESC, id DESC);

CREATE TABLE tags (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai','user')),
  PRIMARY KEY (item_id, tag)
);
CREATE INDEX tags_tag_idx ON tags (tag);

CREATE TABLE spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  filters TEXT NOT NULL DEFAULT '{}'
);
