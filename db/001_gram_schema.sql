-- QuantGram PostgreSQL Schema (001_gram_schema.sql)
-- Standalone schema `quant_gram` strictly outside `quant_platform` (ADR-031).
-- Mirrors the runtime node:sqlite WAL schema in services/gram-media/src/store.mjs.
-- Reuses QuantID (`quant_sub`) and shared ATProto (`did`) identity graph without
-- duplicating any X/microblogging timeline tables.

CREATE SCHEMA IF NOT EXISTS quant_gram;

CREATE TABLE IF NOT EXISTS quant_gram.identities (
  quant_sub         TEXT PRIMARY KEY,
  did               TEXT NOT NULL UNIQUE,
  handle            TEXT NOT NULL UNIQUE,
  display_name      TEXT NOT NULL,
  avatar_color      TEXT NOT NULL DEFAULT '#E11D48',
  verified_creator  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_gram.follows (
  follower_sub  TEXT NOT NULL REFERENCES quant_gram.identities(quant_sub) ON DELETE CASCADE,
  followee_sub  TEXT NOT NULL REFERENCES quant_gram.identities(quant_sub) ON DELETE CASCADE,
  relationship  TEXT NOT NULL CHECK (relationship IN ('following', 'close_friend')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_sub, followee_sub)
);

CREATE INDEX IF NOT EXISTS idx_quant_gram_follows_followee
  ON quant_gram.follows (followee_sub, relationship);

CREATE TABLE IF NOT EXISTS quant_gram.media_posts (
  id                 TEXT PRIMARY KEY,
  author_sub         TEXT NOT NULL REFERENCES quant_gram.identities(quant_sub) ON DELETE CASCADE,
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
  alt_text           TEXT NOT NULL CHECK (length(btrim(alt_text)) > 0),
  visibility         TEXT NOT NULL DEFAULT 'public' CHECK (
    visibility IN ('public', 'followers', 'close_friends')
  ),
  aspect_ratio       TEXT NOT NULL DEFAULT '1:1',
  audio_track        TEXT,
  duration_ms        INTEGER CHECK (duration_ms IS NULL OR duration_ms > 0),
  surface_to_moments BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_story_expiry CHECK (
    (kind = 'story' AND expires_at IS NOT NULL) OR
    (kind <> 'story')
  )
);

CREATE INDEX IF NOT EXISTS idx_quant_gram_posts_kind_created
  ON quant_gram.media_posts (kind, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quant_gram_posts_author_created
  ON quant_gram.media_posts (author_sub, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quant_gram_stories_expiry
  ON quant_gram.media_posts (expires_at)
  WHERE kind = 'story';

CREATE INDEX IF NOT EXISTS idx_quant_gram_moments_surface
  ON quant_gram.media_posts (surface_to_moments, visibility, created_at DESC);

CREATE TABLE IF NOT EXISTS quant_gram.media_assets (
  id           TEXT PRIMARY KEY,
  post_id      TEXT NOT NULL REFERENCES quant_gram.media_posts(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL DEFAULT 0,
  media_type   TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
  mime_type    TEXT NOT NULL,
  storage_uri  TEXT NOT NULL,
  poster_uri   TEXT,
  width        INTEGER NOT NULL CHECK (width > 0),
  height       INTEGER NOT NULL CHECK (height > 0),
  alt_text     TEXT NOT NULL CHECK (length(btrim(alt_text)) > 0),
  phash        TEXT NOT NULL,
  UNIQUE (post_id, position)
);

CREATE INDEX IF NOT EXISTS idx_quant_gram_assets_post
  ON quant_gram.media_assets (post_id, position ASC);

CREATE TABLE IF NOT EXISTS quant_gram.creator_metrics (
  post_id         TEXT PRIMARY KEY REFERENCES quant_gram.media_posts(id) ON DELETE CASCADE,
  views           BIGINT NOT NULL DEFAULT 0,
  likes           BIGINT NOT NULL DEFAULT 0,
  saves           BIGINT NOT NULL DEFAULT 0,
  shares          BIGINT NOT NULL DEFAULT 0,
  reach_accounts  BIGINT NOT NULL DEFAULT 0,
  watch_time_ms   BIGINT NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quant_gram.metric_events (
  id          TEXT PRIMARY KEY,
  post_id     TEXT NOT NULL REFERENCES quant_gram.media_posts(id) ON DELETE CASCADE,
  viewer_sub  TEXT NOT NULL,
  event_type  TEXT NOT NULL CHECK (event_type IN ('view', 'like', 'save', 'share')),
  watch_ms    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_gram_metric_events_reach
  ON quant_gram.metric_events (post_id, viewer_sub);

-- Ozone-compatible ATProto label ledger (com.atproto.label.defs)
CREATE TABLE IF NOT EXISTS quant_gram.moderation_labels (
  id           TEXT PRIMARY KEY,
  post_id      TEXT NOT NULL REFERENCES quant_gram.media_posts(id) ON DELETE CASCADE,
  subject_uri  TEXT NOT NULL,
  src_did      TEXT NOT NULL,
  val          TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('takedown', 'blur', 'warn')),
  neg          BOOLEAN NOT NULL DEFAULT FALSE,
  reason       TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_gram_mod_labels_post
  ON quant_gram.moderation_labels (post_id, val, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quant_gram_mod_labels_subject
  ON quant_gram.moderation_labels (subject_uri, created_at DESC);
