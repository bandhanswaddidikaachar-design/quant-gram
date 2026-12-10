/**
 * QuantGram Domain Service (`services/gram-media`).
 *
 * Implements:
 *   - Shared QuantID `sub` + ATProto `DID` identity & follow graph (no X timeline clone)
 *   - Media-first photo posts, multi-slide carousels, 9:16 Reels, 24h Stories
 *   - Mandatory accessibility altText & 24h ephemeral story expiry
 *   - Creator Studio metrics (views, likes, saves, shares, deduplicated reach, watch time)
 *   - Ozone-compatible moderation labels (`takedown`, `!hide`, `blur`, `sensitive`, `neg`)
 *   - Scoped `QuantChat` Moments projection (`getMomentsFeed`) with zero duplicate DB
 */

import { createHash, randomUUID } from "node:crypto";
import { openStore, withTransaction } from "./store.mjs";

export const STORY_TTL_MS = 24 * 60 * 60 * 1000;

export const KIND_TO_LEXICON = Object.freeze({
  post: "app.quantgram.photo",
  carousel: "app.quantgram.carousel",
  reel: "app.quantgram.reel",
  story: "app.quantgram.story",
});

export const VISIBILITIES = new Set(["public", "followers", "close_friends"]);
export const ENGAGEMENT_EVENTS = new Set(["view", "like", "save", "share"]);
export const TAKEDOWN_VALUES = new Set(["takedown", "!hide", "dmca-takedown", "csam-takedown"]);
export const BLUR_VALUES = new Set(["blur", "sensitive", "nsfw", "graphic-media", "spoiler"]);

function httpError(status, code, message, details = null) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function sha256Hex(input) {
  return createHash("sha256").update(String(input)).digest("hex");
}

function makeCid(payload) {
  return `bafyquant${sha256Hex(JSON.stringify(payload)).slice(0, 46)}`;
}

function makePhash(seed) {
  return `phash_${sha256Hex(seed).slice(0, 16)}`;
}

function requireNonEmpty(value, field, code = `INVALID_${field.toUpperCase()}`) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw httpError(400, code, `${field} is required and must be a non-empty string`);
  }
  return value.trim();
}

export function canViewVisibility(visibility, relationship) {
  if (visibility === "public") return true;
  if (visibility === "followers") {
    return relationship === "self" || relationship === "following" || relationship === "close_friend";
  }
  if (visibility === "close_friends") {
    return relationship === "self" || relationship === "close_friend";
  }
  return false;
}

export function createGramMediaService(options = {}) {
  const dbPath = options.dbPath ?? ":memory:";
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const seedDemo = options.seedDemo ?? false;
  const db = openStore(dbPath);

  function nowMs() {
    return Number(now());
  }

  function nowIso(offsetMs = 0) {
    return new Date(nowMs() + offsetMs).toISOString();
  }

  function getJournalMode() {
    const row = db.prepare("PRAGMA journal_mode;").get();
    return row ? Object.values(row)[0] : "unknown";
  }

  function getIdentity(quantSub) {
    if (!quantSub) return null;
    const row = db.prepare("SELECT * FROM identities WHERE quant_sub = ?").get(quantSub);
    return row ? formatIdentity(row) : null;
  }

  function formatIdentity(row) {
    return {
      quantSub: row.quant_sub,
      did: row.did,
      handle: row.handle,
      displayName: row.display_name,
      avatarColor: row.avatar_color,
      verifiedCreator: Boolean(row.verified_creator),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function upsertIdentity(input) {
    const quantSub = requireNonEmpty(input.quantSub, "quantSub");
    const did = requireNonEmpty(input.did, "did");
    if (!did.startsWith("did:")) {
      throw httpError(400, "INVALID_DID", "did must be a valid ATProto DID (e.g. did:plc:...)");
    }
    const handle = requireNonEmpty(input.handle, "handle");
    const displayName = requireNonEmpty(input.displayName ?? handle, "displayName");
    const avatarColor = typeof input.avatarColor === "string" && input.avatarColor.trim() ? input.avatarColor.trim() : "#E11D48";
    const verifiedCreator = input.verifiedCreator ? 1 : 0;
    const ts = nowIso();

    db.prepare(
      `INSERT INTO identities (quant_sub, did, handle, display_name, avatar_color, verified_creator, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(quant_sub) DO UPDATE SET
         did = excluded.did,
         handle = excluded.handle,
         display_name = excluded.display_name,
         avatar_color = excluded.avatar_color,
         verified_creator = excluded.verified_creator,
         updated_at = excluded.updated_at`,
    ).run(quantSub, did, handle, displayName, avatarColor, verifiedCreator, ts, ts);

    return getIdentity(quantSub);
  }

  function listIdentities() {
    const rows = db.prepare("SELECT * FROM identities ORDER BY created_at ASC, quant_sub ASC").all();
    const followRows = db.prepare("SELECT * FROM follows ORDER BY created_at ASC").all();
    return {
      identities: rows.map(formatIdentity),
      follows: followRows.map((f) => ({
        followerSub: f.follower_sub,
        followeeSub: f.followee_sub,
        relationship: f.relationship,
        createdAt: f.created_at,
      })),
    };
  }

  function setFollow({ followerSub, followeeSub, relationship = "following" }) {
    const fSub = requireNonEmpty(followerSub, "followerSub");
    const tSub = requireNonEmpty(followeeSub, "followeeSub");
    if (fSub === tSub) {
      throw httpError(400, "INVALID_FOLLOW", "followerSub and followeeSub cannot be the same identity");
    }
    if (!getIdentity(fSub) || !getIdentity(tSub)) {
      throw httpError(404, "IDENTITY_NOT_FOUND", "Both followerSub and followeeSub must exist");
    }
    if (relationship === "none") {
      db.prepare("DELETE FROM follows WHERE follower_sub = ? AND followee_sub = ?").run(fSub, tSub);
      return { followerSub: fSub, followeeSub: tSub, relationship: "none" };
    }
    if (relationship !== "following" && relationship !== "close_friend") {
      throw httpError(400, "INVALID_RELATIONSHIP", "relationship must be following, close_friend, or none");
    }
    const ts = nowIso();
    db.prepare(
      `INSERT INTO follows (follower_sub, followee_sub, relationship, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(follower_sub, followee_sub) DO UPDATE SET
         relationship = excluded.relationship,
         created_at = excluded.created_at`,
    ).run(fSub, tSub, relationship, ts);
    return { followerSub: fSub, followeeSub: tSub, relationship, createdAt: ts };
  }

  function getRelationship(viewerSub, authorSub) {
    if (!viewerSub || viewerSub === "anonymous") return "anonymous";
    if (viewerSub === authorSub) return "self";
    const row = db
      .prepare("SELECT relationship FROM follows WHERE follower_sub = ? AND followee_sub = ?")
      .get(viewerSub, authorSub);
    return row ? row.relationship : "none";
  }

  function getModerationMap(postIds) {
    const map = new Map();
    if (!postIds || postIds.length === 0) return map;

    const placeholders = postIds.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT * FROM moderation_labels
         WHERE post_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...postIds);

    const perPostByVal = new Map();
    for (const row of rows) {
      let byVal = perPostByVal.get(row.post_id);
      if (!byVal) {
        byVal = new Map();
        perPostByVal.set(row.post_id, byVal);
      }
      if (row.neg === 1) {
        byVal.delete(row.val);
      } else {
        byVal.set(row.val, {
          id: row.id,
          srcDid: row.src_did,
          val: row.val,
          action: row.action,
          reason: row.reason,
          createdBy: row.created_by,
          createdAt: row.created_at,
        });
      }
    }

    for (const postId of postIds) {
      const byVal = perPostByVal.get(postId);
      const activeLabels = byVal ? Array.from(byVal.values()) : [];
      const hasTakedown = activeLabels.some((l) => l.action === "takedown");
      const hasBlur = activeLabels.some((l) => l.action === "blur");
      const hasWarn = activeLabels.some((l) => l.action === "warn");
      const state = hasTakedown ? "takedown" : hasBlur ? "blur" : hasWarn ? "warn" : "clean";
      map.set(postId, {
        state,
        takedown: hasTakedown,
        mediaMasked: hasBlur,
        labels: activeLabels,
      });
    }
    return map;
  }

  function hydratePosts(rows, viewerSub = null) {
    if (!rows || rows.length === 0) return [];
    const postIds = rows.map((r) => r.id);
    const placeholders = postIds.map(() => "?").join(", ");

    const assetRows = db
      .prepare(`SELECT * FROM media_assets WHERE post_id IN (${placeholders}) ORDER BY position ASC`)
      .all(...postIds);
    const metricRows = db
      .prepare(`SELECT * FROM creator_metrics WHERE post_id IN (${placeholders})`)
      .all(...postIds);
    const authorSubs = Array.from(new Set(rows.map((r) => r.author_sub)));
    const authorPlaceholders = authorSubs.map(() => "?").join(", ");
    const identityRows = db
      .prepare(`SELECT * FROM identities WHERE quant_sub IN (${authorPlaceholders})`)
      .all(...authorSubs);

    const assetsByPost = new Map();
    for (const a of assetRows) {
      const list = assetsByPost.get(a.post_id) ?? [];
      list.push({
        id: a.id,
        position: a.position,
        mediaType: a.media_type,
        mimeType: a.mime_type,
        storageUri: a.storage_uri,
        posterUri: a.poster_uri,
        width: a.width,
        height: a.height,
        altText: a.alt_text,
        phash: a.phash,
      });
      assetsByPost.set(a.post_id, list);
    }

    const metricsByPost = new Map();
    for (const m of metricRows) {
      metricsByPost.set(m.post_id, {
        views: m.views,
        likes: m.likes,
        saves: m.saves,
        shares: m.shares,
        reachAccounts: m.reach_accounts,
        watchTimeMs: m.watch_time_ms,
        updatedAt: m.updated_at,
      });
    }

    const identitiesBySub = new Map();
    for (const idRow of identityRows) {
      identitiesBySub.set(idRow.quant_sub, formatIdentity(idRow));
    }

    const modMap = getModerationMap(postIds);

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      lexicon: row.lexicon,
      atUri: row.at_uri,
      atCid: row.at_cid,
      author: identitiesBySub.get(row.author_sub) ?? {
        quantSub: row.author_sub,
        did: row.author_did,
        handle: row.author_sub,
        displayName: row.author_sub,
        avatarColor: "#E11D48",
        verifiedCreator: false,
      },
      caption: row.caption,
      altText: row.alt_text,
      visibility: row.visibility,
      aspectRatio: row.aspect_ratio,
      audioTrack: row.audio_track,
      durationMs: row.duration_ms,
      surfaceToMoments: Boolean(row.surface_to_moments),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      assets: assetsByPost.get(row.id) ?? [],
      metrics: metricsByPost.get(row.id) ?? {
        views: 0,
        likes: 0,
        saves: 0,
        shares: 0,
        reachAccounts: 0,
        watchTimeMs: 0,
        updatedAt: row.created_at,
      },
      moderation: modMap.get(row.id) ?? {
        state: "clean",
        takedown: false,
        mediaMasked: false,
        labels: [],
      },
      viewerRelationship: getRelationship(viewerSub, row.author_sub),
    }));
  }

  function isExpiredStoryRow(row) {
    return row.kind === "story" && row.expires_at !== null && Date.parse(row.expires_at) <= nowMs();
  }

  function createMediaPost(input) {
    const authorSub = requireNonEmpty(input.authorSub, "authorSub");
    const author = getIdentity(authorSub);
    if (!author) {
      throw httpError(404, "AUTHOR_NOT_FOUND", `Unknown QuantID authorSub: ${authorSub}`);
    }

    const kind = input.kind ?? "post";
    if (!Object.hasOwn(KIND_TO_LEXICON, kind)) {
      throw httpError(400, "INVALID_KIND", "kind must be one of: post, carousel, reel, story");
    }

    const altText = requireNonEmpty(input.altText, "altText", "ALT_TEXT_REQUIRED");
    const caption = typeof input.caption === "string" ? input.caption.trim() : "";
    const visibility = input.visibility ?? "public";
    if (!VISIBILITIES.has(visibility)) {
      throw httpError(400, "INVALID_VISIBILITY", "visibility must be public, followers, or close_friends");
    }

    const rawAssets = Array.isArray(input.assets) ? input.assets : [];
    if (rawAssets.length === 0) {
      throw httpError(400, "ASSETS_REQUIRED", "At least one media asset is required");
    }
    if (kind === "carousel" && rawAssets.length < 2) {
      throw httpError(400, "CAROUSEL_MIN_ITEMS", "Carousel album requires at least 2 media assets");
    }
    if (rawAssets.length > 20) {
      throw httpError(400, "CAROUSEL_MAX_ITEMS", "Carousel album supports at most 20 media assets");
    }

    const defaultAspect = kind === "reel" || kind === "story" ? "9:16" : "4:5";
    const aspectRatio = typeof input.aspectRatio === "string" && input.aspectRatio.trim()
      ? input.aspectRatio.trim()
      : defaultAspect;

    const audioTrack = typeof input.audioTrack === "string" && input.audioTrack.trim()
      ? input.audioTrack.trim()
      : null;

    const durationMs = input.durationMs !== undefined && input.durationMs !== null
      ? Number(input.durationMs)
      : kind === "reel"
        ? 15_000
        : kind === "story"
          ? 6_000
          : null;

    if (durationMs !== null && (!Number.isInteger(durationMs) || durationMs <= 0)) {
      throw httpError(400, "INVALID_DURATION", "durationMs must be a positive integer");
    }

    const surfaceToMoments = input.surfaceToMoments === undefined ? true : Boolean(input.surfaceToMoments);

    const createdMs = nowMs();
    const createdAt = new Date(createdMs).toISOString();
    let expiresAt = null;
    if (kind === "story") {
      const ttlMs = input.ttlMs === undefined || input.ttlMs === null ? STORY_TTL_MS : Number(input.ttlMs);
      if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > STORY_TTL_MS) {
        throw httpError(400, "INVALID_STORY_TTL", "Story TTL must be > 0 and <= 24 hours (86400000 ms)");
      }
      expiresAt = new Date(createdMs + ttlMs).toISOString();
    }

    const postId = input.id && typeof input.id === "string" ? input.id.trim() : `gram_${randomUUID()}`;
    const rkey = postId.replace(/[^a-zA-Z0-9._-]/g, "");
    const lexicon = KIND_TO_LEXICON[kind];
    const atUri = `at://${author.did}/${lexicon}/${rkey}`;

    const normalizedAssets = rawAssets.map((asset, index) => {
      if (!asset || typeof asset !== "object") {
        throw httpError(400, "INVALID_ASSET", `Asset at index ${index} must be an object`);
      }
      const mediaType = asset.mediaType ?? (kind === "reel" ? "video" : "image");
      if (mediaType !== "image" && mediaType !== "video") {
        throw httpError(400, "INVALID_MEDIA_TYPE", "asset.mediaType must be image or video");
      }
      const mimeType =
        typeof asset.mimeType === "string" && asset.mimeType.trim()
          ? asset.mimeType.trim()
          : mediaType === "video"
            ? "application/vnd.apple.mpegurl"
            : "image/svg+xml";
      const storageUri = requireNonEmpty(asset.storageUri, `assets[${index}].storageUri`);
      const defaultW = 1080;
      const defaultH = kind === "reel" || kind === "story" ? 1920 : 1350;
      const width = Number.isInteger(asset.width) && asset.width > 0 ? asset.width : defaultW;
      const height = Number.isInteger(asset.height) && asset.height > 0 ? asset.height : defaultH;
      const assetAlt =
        typeof asset.altText === "string" && asset.altText.trim().length > 0 ? asset.altText.trim() : altText;
      const posterUri =
        typeof asset.posterUri === "string" && asset.posterUri.trim() ? asset.posterUri.trim() : null;
      const phash =
        typeof asset.phash === "string" && asset.phash.trim()
          ? asset.phash.trim()
          : makePhash(`${postId}:${index}:${storageUri}`);

      return {
        id: `ast_${randomUUID()}`,
        postId,
        position: index,
        mediaType,
        mimeType,
        storageUri,
        posterUri,
        width,
        height,
        altText: assetAlt,
        phash,
      };
    });

    if (kind === "reel" && !normalizedAssets.some((a) => a.mediaType === "video")) {
      throw httpError(400, "REEL_REQUIRES_VIDEO", "Reels require at least one video asset");
    }

    const atCid = makeCid({
      atUri,
      authorDid: author.did,
      kind,
      caption,
      altText,
      visibility,
      assets: normalizedAssets.map((a) => ({ storageUri: a.storageUri, phash: a.phash })),
      createdAt,
    });

    withTransaction(db, () => {
      db.prepare(
        `INSERT INTO media_posts (
          id, author_sub, author_did, at_uri, at_cid, lexicon, kind,
          caption, alt_text, visibility, aspect_ratio, audio_track, duration_ms,
          surface_to_moments, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        postId,
        author.quantSub,
        author.did,
        atUri,
        atCid,
        lexicon,
        kind,
        caption,
        altText,
        visibility,
        aspectRatio,
        audioTrack,
        durationMs,
        surfaceToMoments ? 1 : 0,
        expiresAt,
        createdAt,
      );

      const insertAsset = db.prepare(
        `INSERT INTO media_assets (
          id, post_id, position, media_type, mime_type, storage_uri, poster_uri, width, height, alt_text, phash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const a of normalizedAssets) {
        insertAsset.run(
          a.id,
          a.postId,
          a.position,
          a.mediaType,
          a.mimeType,
          a.storageUri,
          a.posterUri,
          a.width,
          a.height,
          a.altText,
          a.phash,
        );
      }

      db.prepare(
        `INSERT INTO creator_metrics (post_id, views, likes, saves, shares, reach_accounts, watch_time_ms, updated_at)
         VALUES (?, 0, 0, 0, 0, 0, 0, ?)`,
      ).run(postId, createdAt);
    });

    return getPost(postId, { viewerSub: author.quantSub });
  }

  function getPost(postId, { viewerSub = null } = {}) {
    const row = db.prepare("SELECT * FROM media_posts WHERE id = ?").get(postId);
    if (!row) {
      throw httpError(404, "POST_NOT_FOUND", `Media post not found: ${postId}`);
    }
    const [hydrated] = hydratePosts([row], viewerSub);
    if (hydrated.moderation.takedown) {
      throw httpError(410, "CONTENT_TAKEDOWN", "Content removed by Ozone moderation label", {
        postId,
        atUri: hydrated.atUri,
        labels: hydrated.moderation.labels,
      });
    }
    if (isExpiredStoryRow(row)) {
      throw httpError(410, "STORY_EXPIRED", "24h ephemeral story has expired", {
        postId,
        expiresAt: row.expires_at,
      });
    }
    const rel = getRelationship(viewerSub, row.author_sub);
    if (!canViewVisibility(row.visibility, rel)) {
      throw httpError(403, "VISIBILITY_FORBIDDEN", "Viewer lacks ACL permission for this media post");
    }
    return hydrated;
  }

  function listFeed({ viewerSub = null, kind = null, authorSub = null, limit = 30, includeBlurred = true } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const clauses = [];
    const params = [];

    if (kind) {
      if (!Object.hasOwn(KIND_TO_LEXICON, kind)) {
        throw httpError(400, "INVALID_KIND", "Unknown media kind filter");
      }
      clauses.push("kind = ?");
      params.push(kind);
    } else {
      clauses.push("kind IN ('post', 'carousel', 'reel')");
    }

    if (authorSub) {
      clauses.push("author_sub = ?");
      params.push(authorSub);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM media_posts ${where} ORDER BY created_at DESC, rowid DESC LIMIT 200`)
      .all(...params);

    const hydrated = hydratePosts(rows, viewerSub);
    const items = [];
    for (const post of hydrated) {
      if (post.moderation.takedown) continue;
      if (post.kind === "story" && post.expiresAt && Date.parse(post.expiresAt) <= nowMs()) continue;
      if (!includeBlurred && post.moderation.mediaMasked) continue;
      if (!canViewVisibility(post.visibility, post.viewerRelationship)) continue;
      items.push(post);
      if (items.length >= safeLimit) break;
    }
    return items;
  }

  function listStories({ viewerSub = null, authorSub = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    const currentIso = nowIso();
    const params = [currentIso];
    let authorFilter = "";
    if (authorSub) {
      authorFilter = "AND author_sub = ?";
      params.push(authorSub);
    }
    const rows = db
      .prepare(
        `SELECT * FROM media_posts
         WHERE kind = 'story' AND expires_at > ? ${authorFilter}
         ORDER BY created_at DESC, rowid DESC
         LIMIT 200`,
      )
      .all(...params);

    const hydrated = hydratePosts(rows, viewerSub);
    const stories = [];
    for (const story of hydrated) {
      if (story.moderation.takedown) continue;
      if (!canViewVisibility(story.visibility, story.viewerRelationship)) continue;
      stories.push(story);
      if (stories.length >= safeLimit) break;
    }

    const ringsByAuthor = new Map();
    for (const s of stories) {
      let ring = ringsByAuthor.get(s.author.quantSub);
      if (!ring) {
        ring = {
          author: s.author,
          activeCount: 0,
          hasCloseFriends: false,
          latestAt: s.createdAt,
          stories: [],
        };
        ringsByAuthor.set(s.author.quantSub, ring);
      }
      ring.activeCount += 1;
      if (s.visibility === "close_friends") ring.hasCloseFriends = true;
      ring.stories.push(s);
    }

    return {
      stories,
      storyRings: Array.from(ringsByAuthor.values()),
    };
  }

  function purgeExpiredStories() {
    const currentIso = nowIso();
    const res = db
      .prepare("DELETE FROM media_posts WHERE kind = 'story' AND expires_at <= ?")
      .run(currentIso);
    return { deletedCount: Number(res.changes ?? 0), purgedAt: currentIso };
  }

  function recordEngagement({ postId, viewerSub = "anonymous", eventType, watchMs = 0 }) {
    if (!ENGAGEMENT_EVENTS.has(eventType)) {
      throw httpError(400, "INVALID_EVENT_TYPE", "eventType must be view, like, save, or share");
    }
    const safeWatchMs = Number.isFinite(Number(watchMs)) && Number(watchMs) > 0 ? Math.round(Number(watchMs)) : 0;

    // Validates post exists, is not expired, is not takedown, and viewer can access it.
    const post = getPost(postId, { viewerSub });
    const ts = nowIso();
    const vSub = typeof viewerSub === "string" && viewerSub.trim() ? viewerSub.trim() : "anonymous";

    withTransaction(db, () => {
      const prior = db
        .prepare("SELECT 1 FROM metric_events WHERE post_id = ? AND viewer_sub = ? LIMIT 1")
        .get(post.id, vSub);
      const isNewReach = prior ? 0 : 1;

      db.prepare(
        `INSERT INTO metric_events (id, post_id, viewer_sub, event_type, watch_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(`evt_${randomUUID()}`, post.id, vSub, eventType, safeWatchMs, ts);

      const colInc =
        eventType === "view"
          ? "views = views + 1"
          : eventType === "like"
            ? "likes = likes + 1"
            : eventType === "save"
              ? "saves = saves + 1"
              : "shares = shares + 1";

      db.prepare(
        `UPDATE creator_metrics
         SET ${colInc},
             reach_accounts = reach_accounts + ?,
             watch_time_ms = watch_time_ms + ?,
             updated_at = ?
         WHERE post_id = ?`,
      ).run(isNewReach, safeWatchMs, ts, post.id);
    });

    const updated = db.prepare("SELECT * FROM creator_metrics WHERE post_id = ?").get(post.id);
    return {
      postId: post.id,
      eventType,
      metrics: {
        views: updated.views,
        likes: updated.likes,
        saves: updated.saves,
        shares: updated.shares,
        reachAccounts: updated.reach_accounts,
        watchTimeMs: updated.watch_time_ms,
        updatedAt: updated.updated_at,
      },
    };
  }

  function getCreatorStudioMetrics({ authorSub = null } = {}) {
    const clauses = [];
    const params = [];
    if (authorSub) {
      clauses.push("author_sub = ?");
      params.push(authorSub);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM media_posts ${where} ORDER BY created_at DESC`).all(...params);
    const hydrated = hydratePosts(rows, authorSub);

    const activePosts = hydrated.filter((p) => !p.moderation.takedown);
    const summary = {
      authorSub: authorSub ?? "all",
      totalItems: activePosts.length,
      totalPosts: activePosts.filter((p) => p.kind === "post").length,
      totalCarousels: activePosts.filter((p) => p.kind === "carousel").length,
      totalReels: activePosts.filter((p) => p.kind === "reel").length,
      totalStories: activePosts.filter((p) => p.kind === "story").length,
      totalViews: 0,
      totalLikes: 0,
      totalSaves: 0,
      totalShares: 0,
      totalReach: 0,
      totalWatchTimeMs: 0,
      saveRatePct: 0,
      posts: [],
    };

    for (const p of activePosts) {
      summary.totalViews += p.metrics.views;
      summary.totalLikes += p.metrics.likes;
      summary.totalSaves += p.metrics.saves;
      summary.totalShares += p.metrics.shares;
      summary.totalReach += p.metrics.reachAccounts;
      summary.totalWatchTimeMs += p.metrics.watchTimeMs;
      summary.posts.push({
        id: p.id,
        kind: p.kind,
        atUri: p.atUri,
        caption: p.caption,
        visibility: p.visibility,
        moderationState: p.moderation.state,
        metrics: p.metrics,
        createdAt: p.createdAt,
      });
    }

    if (summary.totalViews > 0) {
      summary.saveRatePct = Number(((summary.totalSaves / summary.totalViews) * 100).toFixed(2));
    }
    summary.posts.sort((a, b) => b.metrics.views - a.metrics.views);
    return summary;
  }

  function applyModerationLabel(input) {
    const postId = requireNonEmpty(input.postId, "postId");
    const row = db.prepare("SELECT id, at_uri FROM media_posts WHERE id = ?").get(postId);
    if (!row) {
      throw httpError(404, "POST_NOT_FOUND", `Media post not found: ${postId}`);
    }
    const val = requireNonEmpty(input.val, "val").toLowerCase();
    const neg = Boolean(input.neg);
    let action = input.action;
    if (!action) {
      action = TAKEDOWN_VALUES.has(val) ? "takedown" : BLUR_VALUES.has(val) ? "blur" : "warn";
    }
    if (action !== "takedown" && action !== "blur" && action !== "warn") {
      throw httpError(400, "INVALID_LABEL_ACTION", "action must be takedown, blur, or warn");
    }

    const srcDid =
      typeof input.srcDid === "string" && input.srcDid.startsWith("did:")
        ? input.srcDid.trim()
        : "did:plc:ozone.quantrinity.in";
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    const createdBy = typeof input.createdBy === "string" && input.createdBy.trim() ? input.createdBy.trim() : "ozone-moderator";
    const id = `lbl_${randomUUID()}`;
    const createdAt = nowIso();

    db.prepare(
      `INSERT INTO moderation_labels (id, post_id, subject_uri, src_did, val, action, neg, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, postId, row.at_uri, srcDid, val, action, neg ? 1 : 0, reason, createdBy, createdAt);

    const mod = getModerationMap([postId]).get(postId);
    return {
      label: {
        id,
        postId,
        subjectUri: row.at_uri,
        srcDid,
        val,
        action,
        neg,
        reason,
        createdBy,
        createdAt,
      },
      moderation: mod,
    };
  }

  function listModerationLabels({ postId = null } = {}) {
    const rows = postId
      ? db.prepare("SELECT * FROM moderation_labels WHERE post_id = ? ORDER BY created_at DESC, rowid DESC").all(postId)
      : db.prepare("SELECT * FROM moderation_labels ORDER BY created_at DESC, rowid DESC LIMIT 200").all();
    return rows.map((r) => ({
      id: r.id,
      postId: r.post_id,
      subjectUri: r.subject_uri,
      srcDid: r.src_did,
      val: r.val,
      action: r.action,
      neg: Boolean(r.neg),
      reason: r.reason,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }

  /**
   * Scoped QuantChat Moments projection (`GET /v1/moments-feed`).
   * Zero duplicate content DB: projects directly from `media_posts` with strict
   * source-side ACL (`public` / `followers` / `close_friends`), 24h expiry, and
   * Ozone takedown exclusion.
   */
  function getMomentsFeed({ viewerSub = null, ownerSub = null, limit = 20, cursor = null } = {}) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const currentIso = nowIso();
    const clauses = [
      "surface_to_moments = 1",
      "(kind <> 'story' OR expires_at > ?)",
    ];
    const params = [currentIso];

    if (ownerSub) {
      clauses.push("author_sub = ?");
      params.push(ownerSub);
    }
    if (cursor) {
      clauses.push("created_at < ?");
      params.push(cursor);
    }

    const rows = db
      .prepare(
        `SELECT * FROM media_posts
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC
         LIMIT 250`,
      )
      .all(...params);

    const hydrated = hydratePosts(rows, viewerSub);
    const moments = [];
    for (const item of hydrated) {
      if (item.moderation.takedown) continue;
      if (!canViewVisibility(item.visibility, item.viewerRelationship)) continue;
      moments.push({
        postId: item.id,
        kind: item.kind,
        lexicon: item.lexicon,
        atUri: item.atUri,
        atCid: item.atCid,
        author: item.author,
        caption: item.caption,
        altText: item.altText,
        visibility: item.visibility,
        aspectRatio: item.aspectRatio,
        audioTrack: item.audioTrack,
        media: item.assets,
        moderation: item.moderation,
        metrics: {
          views: item.metrics.views,
          likes: item.metrics.likes,
          saves: item.metrics.saves,
          shares: item.metrics.shares,
        },
        expiresAt: item.expiresAt,
        createdAt: item.createdAt,
      });
      if (moments.length >= safeLimit) break;
    }

    const nextCursor = moments.length === safeLimit ? moments[moments.length - 1].createdAt : null;

    return {
      source: "quant-gram",
      zeroDuplicateDb: true,
      aclEnforced: true,
      viewerSub: viewerSub ?? "anonymous",
      generatedAt: currentIso,
      count: moments.length,
      nextCursor,
      moments,
    };
  }

  function seedDemoData() {
    const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM identities").get();
    if (countRow && countRow.cnt > 0) return false;

    upsertIdentity({
      quantSub: "qid_sub_ananya",
      did: "did:plc:quantgramananya01",
      handle: "ananya.quantzing.com",
      displayName: "Ananya Rao",
      avatarColor: "#E11D48",
      verifiedCreator: true,
    });
    upsertIdentity({
      quantSub: "qid_sub_rohan",
      did: "did:plc:quantgramrohan02",
      handle: "rohan.quantzing.com",
      displayName: "Rohan Verma",
      avatarColor: "#F59E0B",
      verifiedCreator: true,
    });
    upsertIdentity({
      quantSub: "qid_sub_meera",
      did: "did:plc:quantgrammeera03",
      handle: "meera.quantzing.com",
      displayName: "Meera Iyer",
      avatarColor: "#8B5CF6",
      verifiedCreator: false,
    });
    upsertIdentity({
      quantSub: "qid_sub_guest",
      did: "did:plc:quantgramguest04",
      handle: "guest.quantzing.com",
      displayName: "Public Explorer",
      avatarColor: "#0EA5E9",
      verifiedCreator: false,
    });

    setFollow({ followerSub: "qid_sub_rohan", followeeSub: "qid_sub_ananya", relationship: "close_friend" });
    setFollow({ followerSub: "qid_sub_meera", followeeSub: "qid_sub_ananya", relationship: "following" });
    setFollow({ followerSub: "qid_sub_ananya", followeeSub: "qid_sub_rohan", relationship: "close_friend" });

    const reel1 = createMediaPost({
      id: "gram_reel_monsoon_01",
      authorSub: "qid_sub_ananya",
      kind: "reel",
      caption: "9:16 night-rain tramway reel shot in Kolkata — zero compression loss on QuantStorage.",
      altText: "Vertical 9:16 night streetcar gliding through neon reflections on wet rain-slicked cobblestones",
      visibility: "public",
      aspectRatio: "9:16",
      audioTrack: "Monsoon Synth (Licensed QuantAudio)",
      durationMs: 18400,
      assets: [
        {
          mediaType: "video",
          mimeType: "application/vnd.apple.mpegurl",
          storageUri: "/v1/media-preview/reel-monsoon.svg",
          posterUri: "/v1/media-preview/reel-monsoon.svg",
          width: 1080,
          height: 1920,
        },
      ],
    });
    recordEngagement({ postId: reel1.id, viewerSub: "qid_sub_rohan", eventType: "view", watchMs: 16200 });
    recordEngagement({ postId: reel1.id, viewerSub: "qid_sub_meera", eventType: "view", watchMs: 14100 });
    recordEngagement({ postId: reel1.id, viewerSub: "qid_sub_meera", eventType: "save" });
    recordEngagement({ postId: reel1.id, viewerSub: "qid_sub_rohan", eventType: "share" });

    const reel2 = createMediaPost({
      id: "gram_reel_studio_02",
      authorSub: "qid_sub_rohan",
      kind: "reel",
      caption: "Behind the synth rack — modular clock sync test for upcoming live drop.",
      altText: "Vertical 9:16 close-up of glowing amber and rose patch cables on an analog synthesizer rack",
      visibility: "public",
      aspectRatio: "9:16",
      audioTrack: "Amber Pulse 124 BPM",
      durationMs: 22000,
      assets: [
        {
          mediaType: "video",
          mimeType: "application/vnd.apple.mpegurl",
          storageUri: "/v1/media-preview/reel-synth.svg",
          posterUri: "/v1/media-preview/reel-synth.svg",
          width: 1080,
          height: 1920,
        },
      ],
    });
    recordEngagement({ postId: reel2.id, viewerSub: "qid_sub_ananya", eventType: "view", watchMs: 19000 });
    recordEngagement({ postId: reel2.id, viewerSub: "qid_sub_ananya", eventType: "like" });

    const carousel = createMediaPost({
      id: "gram_carousel_arch_01",
      authorSub: "qid_sub_ananya",
      kind: "carousel",
      caption: "Brutalist concrete & warm cedar geometry — 3-frame study.",
      altText: "Three-slide architectural photography series showing dramatic concrete lightwells and timber louvers",
      visibility: "public",
      aspectRatio: "4:5",
      assets: [
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/carousel-1.svg",
          width: 1080,
          height: 1350,
          altText: "Slide 1: Sunlight slicing across a raw concrete atrium",
        },
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/carousel-2.svg",
          width: 1080,
          height: 1350,
          altText: "Slide 2: Warm cedar louver pattern casting diagonal shadows",
        },
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/carousel-3.svg",
          width: 1080,
          height: 1350,
          altText: "Slide 3: Rooftop reflection pool framing twilight sky",
        },
      ],
    });
    recordEngagement({ postId: carousel.id, viewerSub: "qid_sub_meera", eventType: "view" });
    recordEngagement({ postId: carousel.id, viewerSub: "qid_sub_meera", eventType: "save" });

    createMediaPost({
      id: "gram_post_followers_01",
      authorSub: "qid_sub_ananya",
      kind: "post",
      caption: "Followers-only contact sheet from today's 35mm darkroom pull.",
      altText: "Monochrome 35mm film contact sheet with grease-pencil crop marks on a light table",
      visibility: "followers",
      aspectRatio: "4:5",
      assets: [
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/post-darkroom.svg",
          width: 1080,
          height: 1350,
        },
      ],
    });

    createMediaPost({
      id: "gram_story_ananya_public",
      authorSub: "qid_sub_ananya",
      kind: "story",
      caption: "24h Story: Morning espresso & color grading presets.",
      altText: "Vertical story frame showing iced espresso beside a color-grading waveform monitor",
      visibility: "public",
      aspectRatio: "9:16",
      assets: [
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/story-studio.svg",
          width: 1080,
          height: 1920,
        },
      ],
    });

    createMediaPost({
      id: "gram_story_ananya_cf",
      authorSub: "qid_sub_ananya",
      kind: "story",
      caption: "Close Friends only: Unreleased tour poster rough cut.",
      altText: "Close friends 24h story showing neon rose tour poster typography work-in-progress",
      visibility: "close_friends",
      aspectRatio: "9:16",
      assets: [
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/story-closefriends.svg",
          width: 1080,
          height: 1920,
        },
      ],
    });

    createMediaPost({
      id: "gram_story_rohan_public",
      authorSub: "qid_sub_rohan",
      kind: "story",
      caption: "24h Story: Soundcheck from Studio B.",
      altText: "Vertical story frame of stage monitors and rose-amber stage wash lighting",
      visibility: "public",
      aspectRatio: "9:16",
      assets: [
        {
          mediaType: "image",
          storageUri: "/v1/media-preview/reel-synth.svg",
          width: 1080,
          height: 1920,
        },
      ],
    });

    return true;
  }

  if (seedDemo) {
    seedDemoData();
  }

  return {
    db,
    nowMs,
    nowIso,
    getJournalMode,
    upsertIdentity,
    getIdentity,
    listIdentities,
    setFollow,
    getRelationship,
    createMediaPost,
    getPost,
    listFeed,
    listReels: (opts = {}) => listFeed({ ...opts, kind: "reel" }),
    listStories,
    purgeExpiredStories,
    recordEngagement,
    getCreatorStudioMetrics,
    applyModerationLabel,
    listModerationLabels,
    getMomentsFeed,
    seedDemoData,
    close: () => {
      try {
        db.close();
      } catch {
        // already closed
      }
    },
  };
}
