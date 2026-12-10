# QuantGram — `quant-gram`

**QuantGram** is Quantrinity's standalone, media-first photo, carousel, 9:16 Reels,
and 24-hour ephemeral Stories application built on the shared ATProto identity and
follow graph. Per **ADR-031**, it lives strictly outside `quant-platform` as an
independent repository with an isolated database schema (`quant_gram`) and zero
AGPL components (no Pixelfed, no Immich).

## Key capabilities (`QGR-01` Bootstrap)

- **Shared ATProto Identity & Follow Graph (not an X timeline clone):**
  Links every creator and viewer to both their QuantID OIDC `sub` and ATProto
  `did` (`@handle.quantzing.com`). Media records emit `app.quantgram.*` AT-URIs
  and deterministic CIDs while reusing the shared follow/close-friend graph.
- **Media-First Persistence (`services/gram-media`):**
  Zero-dependency Node.js 24 ESM service backed by `node:sqlite` in WAL mode
  (`synchronous = FULL`, `foreign_keys = ON`) with matching PostgreSQL DDL in
  `db/001_gram_schema.sql`. Supports single media posts, multi-slide carousel
  albums, vertical 9:16 Reels, and 24-hour auto-expiring Stories with mandatory
  accessibility `altText`.
- **Creator Studio Metrics:**
  Tracks deduplicated account reach, views, likes, saves, shares, watch time,
  and per-post save-rate insights (`GET /v1/creator/studio`).
- **Ozone-Compatible Moderation Labels:**
  Implements ATProto/Ozone-compatible label evaluation (`takedown`, `!hide`,
  `blur`, `sensitive`, `nsfw`) with label negation (`neg: true`). Active takedowns
  remove media from all feeds, stories, reels, and `QuantChat` Moments and return
  `410 Gone` on direct reads.
- **Scoped `QuantChat` Moments Projection (`GET /v1/moments-feed`):**
  Exposes ACL-filtered (`public`, `followers`, `close_friends`), non-expired,
  moderation-clean Moments directly to `QuantChat` with zero duplicate content
  database.
- **Dark-First Mobbin Instagram/Reels Preview (`apps/web/`):**
  AMOLED-black (`#000000`) media-first preview with a 24h Story ring rail,
  9:16 Reels stage, carousel slide viewer, Creator Studio dashboard, QuantChat
  Moments projection inspector, and QuantID switcher hooks.

## Repository layout

```text
quant-gram/
├── .github/workflows/ci.yml               # Reusable QuantOS license firewall + node --test CI
├── LICENSE                                # MIT
├── NOTICES.txt                            # ATProto & Ozone (MIT/Apache-2.0) + Node 24 notices
├── REPO_MANIFEST.json                     # Standalone manifest (port 4320, quant_gram, ATProto)
├── package.json                           # Root scripts (zero runtime deps)
├── db/
│   └── 001_gram_schema.sql                # Isolated Postgres schema (`quant_gram`) with RLS
├── apps/web/
│   ├── index.html                         # Dark-first Instagram/Reels UI preview
│   ├── styles.css                         # AMOLED dark + Creator Rose (#E11D48) design tokens
│   └── app.mjs                            # Story rail, 9:16 Reels, Composer, Studio, QuantID switcher
└── services/gram-media/
    ├── package.json
    ├── src/
    │   ├── index.mjs                      # HTTP entrypoint (default 127.0.0.1:4320)
    │   ├── store.mjs                      # node:sqlite WAL store & idempotent schema + demo seed
    │   ├── service.mjs                    # Domain logic (ATProto records, 24h expiry, Ozone labels, ACL)
    │   └── server.mjs                     # REST API + static apps/web server
    └── tests/
        └── gram-media.test.mjs            # Acceptance tests (node --test)
```

## Run and test

Requires **Node.js 24+** (`node:sqlite`, `node:http`, `node:crypto`; no `npm install` needed).

```powershell
# Run the test suite
node --test services/gram-media/tests/gram-media.test.mjs

# Start the local gram-media server & web preview (http://127.0.0.1:4320)
node services/gram-media/src/index.mjs
```

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `QUANT_GRAM_PORT` | `4320` | HTTP listen port |
| `QUANT_GRAM_BIND` | `127.0.0.1` | Bind host |
| `QUANT_GRAM_DB_PATH` | `.data/quant-gram.sqlite` | SQLite WAL database path |
| `QUANT_GRAM_SEED_DEMO` | `true` | Seed sample ATProto identities, Reels, Carousels, and 24h Stories when empty |

## HTTP API surface

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/healthz` | Service health & SQLite WAL status |
| `GET` | `/v1/identities` | List linked QuantID `sub` + ATProto `DID` identities & follow graph |
| `PUT` | `/v1/identities` | Upsert QuantID `sub` ↔ ATProto `DID` identity |
| `PUT` | `/v1/follows` | Update shared follow / close-friend edge |
| `GET` | `/v1/feed` | Media-first grid feed (`post`, `carousel`, `reel`) with Ozone & ACL filtering |
| `GET` | `/v1/reels` | Vertical 9:16 Reels stream |
| `GET` | `/v1/stories` | Active 24h ephemeral Stories (auto-excludes expired & takedown items) |
| `POST` | `/v1/posts` | Publish photo, carousel, reel, or 24h story (`altText` required) |
| `GET` | `/v1/posts/:id` | Fetch single post/reel/story (`410` if expired or taken down) |
| `POST` | `/v1/posts/:id/engage` | Record `view`, `like`, `save`, or `share` into Creator Studio metrics |
| `GET` | `/v1/creator/studio` | Creator Studio totals & per-post analytics |
| `POST` | `/v1/moderation/labels` | Apply or negate (`neg: true`) Ozone-compatible moderation labels |
| `GET` | `/v1/moderation/labels` | Inspect moderation label ledger |
| `GET` | `/v1/moments-feed` | Scoped ACL projection for `QuantChat` Moments (zero duplicate DB) |
