PRAGMA foreign_keys = ON;

CREATE TABLE videos (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'manual',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  privacy TEXT NOT NULL DEFAULT 'private',
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  publicly_embeddable INTEGER NOT NULL DEFAULT 0 CHECK (publicly_embeddable IN (0, 1)),
  current_version_id TEXT,
  source_modified_at TEXT,
  provider_metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE versions (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('uploading','queued','transferring','processing','ready','failed','deleted')),
  source_key TEXT NOT NULL,
  source_name TEXT,
  source_content_type TEXT,
  source_size INTEGER,
  source_kind TEXT NOT NULL DEFAULT 'upload',
  master_key TEXT,
  poster_key TEXT,
  width INTEGER,
  height INTEGER,
  duration_seconds REAL,
  frame_rate REAL,
  renditions TEXT NOT NULL DEFAULT '[]',
  caption_tracks TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  published_at TEXT,
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
);

CREATE INDEX versions_video_created_idx ON versions(video_id, created_at DESC);
CREATE INDEX versions_status_idx ON versions(status);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  expected_size INTEGER NOT NULL,
  duration_seconds REAL,
  status TEXT NOT NULL DEFAULT 'uploading',
  parts TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE,
  FOREIGN KEY (version_id) REFERENCES versions(id) ON DELETE CASCADE
);

CREATE TABLE imports (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'vimeo',
  app_id TEXT NOT NULL,
  encrypted_token TEXT,
  token_iv TEXT,
  status TEXT NOT NULL CHECK (status IN ('scanning','awaiting_confirmation','queued','running','complete','failed','cancelled')),
  scan_cursor TEXT,
  total_items INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  total_duration_seconds REAL NOT NULL DEFAULT 0,
  projected_stream_bytes INTEGER NOT NULL DEFAULT 0,
  completed_items INTEGER NOT NULL DEFAULT 0,
  skipped_items INTEGER NOT NULL DEFAULT 0,
  failed_items INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE import_items (
  import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scanned','queued','transferring','processing','ready','skipped','failed')),
  title TEXT NOT NULL DEFAULT '',
  privacy TEXT NOT NULL DEFAULT 'private',
  publicly_embeddable INTEGER NOT NULL DEFAULT 0,
  modified_at TEXT,
  width INTEGER,
  height INTEGER,
  duration_seconds REAL,
  source_bytes INTEGER,
  source_kind TEXT,
  version_id TEXT,
  workflow_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (import_id, video_id)
);

CREATE INDEX import_items_status_idx ON import_items(import_id, status);
