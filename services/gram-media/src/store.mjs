/**
 * SQLite WAL store (node:sqlite) for QuantGram `gram-media`.
 *
 * Mirrors `db/001_gram_schema.sql` with WAL durability (`journal_mode = WAL`,
 * `synchronous = FULL`, `foreign_keys = ON`) and zero external dependencies.
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS identities (
  quant_sub         TEXT PRIMARY KEY,
  did               TEXT NOT NULL UNIQUE,
  handle            TEXT NOT NULL UNIQUE,
  display_name      TEXT NOT NULL,
  avatar_color      TEXT NOT NULL DEFAULT '#E11D48',
  verified_creator  INTEGER NOT NULL DEFAULT 0 CHECK (verified_creator IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS follows (
  follower_sub  TEXT NOT NULL REFERENCES identities(quant_sub) ON DELETE CASCADE,
  followee_sub  TEXT NOT NULL REFERENCES identities(quant_sub) ON DELETE CASCADE,
  relationship  TEXT NOT NULL CHECK (relationship IN ('following', 'close_friend')),
  created_at    TEXT NOT NULL,
  PRIMARY KEY (follower_sub, followee_sub)
);

CREATE INDEX IF NOT EXISTS idx_follows_followee
  ON follows (followee_sub, relationship);

CREATE TABLE IF NOT EXISTS media_posts (
  id                 TEXT PRIMARY KEY,
  author_sub         TEXT NOT NULL REFERENCES identities(quant_sub) ON DELETE CASCADE,
  author_did         TEXT NOT NULL,
  at_uri             TEXT NOT NULL UNIQUE,
  at_cid             TEXT NOT NULL,
  lexicon            TEXT NOT NULL CHECK (
    lexicon IN (
      'app.quantgram.photo',
      'app.quantgram.carousel',
      'app.quantgram.reel',
      'app.quantgram.story'
    )
  ),
  kind               TEXT NOT NULL CHECK (kind IN ('post', 'carousel', 'reel', 'story')),
  caption            TEXT NOT NULL DEFAULT '',
  alt_text           TEXT NOT NULL CHECK (length(trim(alt_text)) > 0),
  visibility         TEXT NOT NULL DEFAULT 'public' CHECK (
    visibility IN ('public', 'followers', 'close_friends')
  ),
  aspect_ratio       TEXT NOT NULL DEFAULT '1:1',
  audio_track        TEXT,
  duration_ms        INTEGER,
  surface_to_moments INTEGER NOT NULL DEFAULT 1 CHECK (surface_to_moments IN (0, 1)),
  expires_at         TEXT,
  created_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_posts_kind_created
  ON media_posts (kind, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_posts_author_created
  ON media_posts (author_sub, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_posts_moments
  ON media_posts (surface_to_moments, visibility, created_at DESC);

CREATE TABLE IF NOT EXISTS media_assets (
  id           TEXT PRIMARY KEY,
  post_id      TEXT NOT NULL REFERENCES media_posts(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL DEFAULT 0,
  media_type   TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
  mime_type    TEXT NOT NULL,
  storage_uri  TEXT NOT NULL,
  poster_uri   TEXT,
  width        INTEGER NOT NULL CHECK (width > 0),
  height       INTEGER NOT NULL CHECK (height > 0),
  alt_text     TEXT NOT NULL CHECK (length(trim(alt_text)) > 0),
  phash        TEXT NOT NULL,
  UNIQUE (post_id, position)
);

CREATE INDEX IF NOT EXISTS idx_media_assets_post
  ON media_assets (post_id, position ASC);

CREATE TABLE IF NOT EXISTS creator_metrics (
  post_id         TEXT PRIMARY KEY REFERENCES media_posts(id) ON DELETE CASCADE,
  views           INTEGER NOT NULL DEFAULT 0,
  likes           INTEGER NOT NULL DEFAULT 0,
  saves           INTEGER NOT NULL DEFAULT 0,
  shares          INTEGER NOT NULL DEFAULT 0,
  reach_accounts  INTEGER NOT NULL DEFAULT 0,
  watch_time_ms   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metric_events (
  id          TEXT PRIMARY KEY,
  post_id     TEXT NOT NULL REFERENCES media_posts(id) ON DELETE CASCADE,
  viewer_sub  TEXT NOT NULL,
  event_type  TEXT NOT NULL CHECK (event_type IN ('view', 'like', 'save', 'share')),
  watch_ms    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_metric_events_reach
  ON metric_events (post_id, viewer_sub);

CREATE TABLE IF NOT EXISTS moderation_labels (
  id           TEXT PRIMARY KEY,
  post_id      TEXT NOT NULL REFERENCES media_posts(id) ON DELETE CASCADE,
  subject_uri  TEXT NOT NULL,
  src_did      TEXT NOT NULL,
  val          TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('takedown', 'blur', 'warn')),
  neg          INTEGER NOT NULL DEFAULT 0 CHECK (neg IN (0, 1)),
  reason       TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_moderation_labels_post
  ON moderation_labels (post_id, val, created_at DESC);
`;

export function openStore(dbPath) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const out = fn();
    db.exec("COMMIT;");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore if already rolled back
    }
    throw err;
  }
}
