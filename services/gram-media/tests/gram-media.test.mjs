/**
 * QuantGram `gram-media` acceptance suite (QGR-01, ADR-011, ADR-031).
 *
 * Proves through real HTTP + real node:sqlite WAL persistence:
 *   1. SQLite WAL mode & full persistence across server restart
 *   2. Media-first post, carousel album, 9:16 Reel, and 24h Story creation + mandatory altText
 *   3. 24h ephemeral story expiry (active before 24h, 410 + excluded after 24h)
 *   4. Ozone moderation labels (blur mask, takedown 410 + feed/moments exclusion, negation restore)
 *   5. Scoped QuantChat Moments projection (`GET /v1/moments-feed`) with strict ACL & zero duplicate DB
 *   6. Creator Studio metrics (views, saves, shares, deduplicated reach)
 *   7. Dark-first Mobbin Instagram/Reels web UI serving (`apps/web/`) + security headers
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createGramMediaServer } from "../src/server.mjs";
import { STORY_TTL_MS } from "../src/service.mjs";

function httpCall(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: {
          ...(payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolvePromise({ status: res.statusCode, headers: res.headers, text, body: json });
        });
      },
    );
    req.on("error", rejectPromise);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "quant-gram-test-"));
}

test("1. WAL persistence across process restart (identities, carousel, 9:16 reel, metrics, labels)", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "gram.sqlite");
  let clockMs = Date.parse("2026-12-10T10:00:00.000Z");

  let app = createGramMediaServer({ dbPath, now: () => clockMs, seedDemo: false });
  let listener = await app.listen(0, "127.0.0.1");

  try {
    const health = await httpCall(listener.port, "GET", "/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.body.journalMode, "wal");

    // Link QuantID sub + ATProto DID
    const id1 = await httpCall(listener.port, "PUT", "/v1/identities", {
      body: {
        quantSub: "qid_creator_1",
        did: "did:plc:creator001",
        handle: "creator1.quantzing.com",
        displayName: "Creator One",
        verifiedCreator: true,
      },
    });
    assert.equal(id1.status, 200);
    assert.equal(id1.body.identity.did, "did:plc:creator001");

    const id2 = await httpCall(listener.port, "PUT", "/v1/identities", {
      body: {
        quantSub: "qid_viewer_1",
        did: "did:plc:viewer001",
        handle: "viewer1.quantzing.com",
        displayName: "Viewer One",
      },
    });
    assert.equal(id2.status, 200);

    // Publish multi-slide carousel
    const carouselRes = await httpCall(listener.port, "POST", "/v1/posts", {
      body: {
        id: "post_carousel_persist",
        authorSub: "qid_creator_1",
        kind: "carousel",
        caption: "Architecture 2-slide album",
        altText: "Two-slide architectural glass and concrete atrium study",
        visibility: "public",
        assets: [
          { mediaType: "image", storageUri: "/v1/media-preview/carousel-1.svg", width: 1080, height: 1350 },
          { mediaType: "image", storageUri: "/v1/media-preview/carousel-2.svg", width: 1080, height: 1350 },
        ],
      },
    });
    assert.equal(carouselRes.status, 201);
    assert.equal(carouselRes.body.post.lexicon, "app.quantgram.carousel");
    assert.equal(carouselRes.body.post.assets.length, 2);
    assert.match(carouselRes.body.post.atUri, /^at:\/\/did:plc:creator001\/app\.quantgram\.carousel\//);

    // Publish 9:16 Reel
    const reelRes = await httpCall(listener.port, "POST", "/v1/posts", {
      body: {
        id: "post_reel_persist",
        authorSub: "qid_creator_1",
        kind: "reel",
        caption: "Night tram reel",
        altText: "9:16 night tramway in rain",
        aspectRatio: "9:16",
        audioTrack: "Monsoon Synth",
        assets: [
          {
            mediaType: "video",
            storageUri: "/v1/media-preview/reel-monsoon.svg",
            posterUri: "/v1/media-preview/reel-monsoon.svg",
            width: 1080,
            height: 1920,
          },
        ],
      },
    });
    assert.equal(reelRes.status, 201);
    assert.equal(reelRes.body.post.aspectRatio, "9:16");

    // Record engagement & blur label
    await httpCall(listener.port, "POST", "/v1/posts/post_reel_persist/engage", {
      body: { viewerSub: "qid_viewer_1", eventType: "view", watchMs: 12000 },
    });
    await httpCall(listener.port, "POST", "/v1/posts/post_reel_persist/engage", {
      body: { viewerSub: "qid_viewer_1", eventType: "save" },
    });
    await httpCall(listener.port, "POST", "/v1/moderation/labels", {
      body: { postId: "post_carousel_persist", val: "sensitive", reason: "Flashing strobe" },
    });
  } finally {
    await app.close();
  }

  // Reopen a brand-new server instance against the exact same SQLite WAL file
  app = createGramMediaServer({ dbPath, now: () => clockMs, seedDemo: false });
  listener = await app.listen(0, "127.0.0.1");
  try {
    const feed = await httpCall(listener.port, "GET", "/v1/feed?viewerSub=qid_viewer_1");
    assert.equal(feed.status, 200);
    assert.equal(feed.body.count, 2);

    const persistedCarousel = feed.body.items.find((p) => p.id === "post_carousel_persist");
    assert.ok(persistedCarousel);
    assert.equal(persistedCarousel.assets.length, 2);
    assert.equal(persistedCarousel.moderation.state, "blur");
    assert.equal(persistedCarousel.moderation.mediaMasked, true);

    const studio = await httpCall(listener.port, "GET", "/v1/creator/studio?authorSub=qid_creator_1");
    assert.equal(studio.status, 200);
    assert.equal(studio.body.totalViews, 1);
    assert.equal(studio.body.totalSaves, 1);
    assert.equal(studio.body.totalReach, 1);
    assert.equal(studio.body.totalWatchTimeMs, 12000);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("2. 24h ephemeral story expiry (active before 24h, expired 410 + excluded after 24h)", async () => {
  const t0 = Date.parse("2026-12-10T12:00:00.000Z");
  let clockMs = t0;
  const app = createGramMediaServer({ dbPath: ":memory:", now: () => clockMs, seedDemo: false });
  const { port } = await app.listen(0, "127.0.0.1");

  try {
    await httpCall(port, "PUT", "/v1/identities", {
      body: {
        quantSub: "qid_story_author",
        did: "did:plc:storyauthor01",
        handle: "story.quantzing.com",
        displayName: "Story Author",
      },
    });

    const created = await httpCall(port, "POST", "/v1/posts", {
      body: {
        id: "story_24h_01",
        authorSub: "qid_story_author",
        kind: "story",
        caption: "24h coffee check-in",
        altText: "Vertical espresso cup on dark slate counter",
        visibility: "public",
        assets: [{ mediaType: "image", storageUri: "/v1/media-preview/story-studio.svg", width: 1080, height: 1920 }],
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.post.lexicon, "app.quantgram.story");
    assert.equal(created.body.post.expiresAt, new Date(t0 + STORY_TTL_MS).toISOString());

    // At 23h 59m 59s -> still active
    clockMs = t0 + STORY_TTL_MS - 1000;
    const beforeStories = await httpCall(port, "GET", "/v1/stories");
    assert.equal(beforeStories.status, 200);
    assert.equal(beforeStories.body.count, 1);
    assert.equal(beforeStories.body.storyRings.length, 1);

    const beforeMoments = await httpCall(port, "GET", "/v1/moments-feed");
    assert.equal(beforeMoments.status, 200);
    assert.equal(beforeMoments.body.count, 1);

    // At 24h + 1s -> expired
    clockMs = t0 + STORY_TTL_MS + 1000;
    const afterStories = await httpCall(port, "GET", "/v1/stories");
    assert.equal(afterStories.status, 200);
    assert.equal(afterStories.body.count, 0);
    assert.equal(afterStories.body.storyRings.length, 0);

    const afterMoments = await httpCall(port, "GET", "/v1/moments-feed");
    assert.equal(afterMoments.status, 200);
    assert.equal(afterMoments.body.count, 0);

    const directGet = await httpCall(port, "GET", "/v1/posts/story_24h_01");
    assert.equal(directGet.status, 410);
    assert.equal(directGet.body.code, "STORY_EXPIRED");

    const purged = await httpCall(port, "POST", "/v1/stories/purge-expired");
    assert.equal(purged.status, 200);
    assert.equal(purged.body.deletedCount, 1);
  } finally {
    await app.close();
  }
});

test("3. Ozone moderation takedown enforcement, blur masking, and label negation", async () => {
  const app = createGramMediaServer({ dbPath: ":memory:", seedDemo: false });
  const { port } = await app.listen(0, "127.0.0.1");

  try {
    await httpCall(port, "PUT", "/v1/identities", {
      body: {
        quantSub: "qid_mod_author",
        did: "did:plc:modauthor01",
        handle: "mod.quantzing.com",
        displayName: "Mod Author",
      },
    });

    await httpCall(port, "POST", "/v1/posts", {
      body: {
        id: "reel_mod_target",
        authorSub: "qid_mod_author",
        kind: "reel",
        caption: "Moderation test reel",
        altText: "Test vertical reel clip",
        visibility: "public",
        assets: [{ mediaType: "video", storageUri: "/v1/media-preview/reel-synth.svg", width: 1080, height: 1920 }],
      },
    });

    // Apply blur label
    const blurRes = await httpCall(port, "POST", "/v1/moderation/labels", {
      body: { postId: "reel_mod_target", val: "nsfw", reason: "Sensitive visual preview" },
    });
    assert.equal(blurRes.status, 201);
    assert.equal(blurRes.body.moderation.state, "blur");
    assert.equal(blurRes.body.moderation.mediaMasked, true);

    const feedBlurred = await httpCall(port, "GET", "/v1/feed");
    assert.equal(feedBlurred.body.count, 1);
    assert.equal(feedBlurred.body.items[0].moderation.mediaMasked, true);

    // Apply Ozone takedown (!hide / takedown)
    const tdRes = await httpCall(port, "POST", "/v1/moderation/labels", {
      body: { postId: "reel_mod_target", val: "!hide", reason: "Policy violation takedown" },
    });
    assert.equal(tdRes.status, 201);
    assert.equal(tdRes.body.moderation.takedown, true);

    // Excluded from /v1/feed, /v1/reels, and QuantChat /v1/moments-feed
    const feedAfter = await httpCall(port, "GET", "/v1/feed");
    assert.equal(feedAfter.body.count, 0);

    const reelsAfter = await httpCall(port, "GET", "/v1/reels");
    assert.equal(reelsAfter.body.count, 0);

    const momentsAfter = await httpCall(port, "GET", "/v1/moments-feed");
    assert.equal(momentsAfter.body.count, 0);

    // Direct read returns 410 CONTENT_TAKEDOWN
    const directRes = await httpCall(port, "GET", "/v1/posts/reel_mod_target");
    assert.equal(directRes.status, 410);
    assert.equal(directRes.body.code, "CONTENT_TAKEDOWN");

    // Negate !hide label -> restores visibility (still blurred until nsfw negated)
    const negateRes = await httpCall(port, "POST", "/v1/moderation/labels", {
      body: { postId: "reel_mod_target", val: "!hide", neg: true, reason: "Appeal granted" },
    });
    assert.equal(negateRes.status, 201);
    assert.equal(negateRes.body.moderation.takedown, false);

    const momentsRestored = await httpCall(port, "GET", "/v1/moments-feed");
    assert.equal(momentsRestored.body.count, 1);
  } finally {
    await app.close();
  }
});

test("4. QuantChat Moments scoped ACL projection, mandatory altText, and Creator Studio metrics", async () => {
  const app = createGramMediaServer({ dbPath: ":memory:", seedDemo: false });
  const { port } = await app.listen(0, "127.0.0.1");

  try {
    for (const user of [
      { quantSub: "qid_alice", did: "did:plc:alice01", handle: "alice.quantzing.com", displayName: "Alice" },
      { quantSub: "qid_bob_follower", did: "did:plc:bob02", handle: "bob.quantzing.com", displayName: "Bob" },
      { quantSub: "qid_carol_cf", did: "did:plc:carol03", handle: "carol.quantzing.com", displayName: "Carol" },
      { quantSub: "qid_dave_stranger", did: "did:plc:dave04", handle: "dave.quantzing.com", displayName: "Dave" },
    ]) {
      await httpCall(port, "PUT", "/v1/identities", { body: user });
    }

    await httpCall(port, "PUT", "/v1/follows", {
      body: { followerSub: "qid_bob_follower", followeeSub: "qid_alice", relationship: "following" },
    });
    await httpCall(port, "PUT", "/v1/follows", {
      body: { followerSub: "qid_carol_cf", followeeSub: "qid_alice", relationship: "close_friend" },
    });

    // Mandatory altText enforced
    const missingAlt = await httpCall(port, "POST", "/v1/posts", {
      body: {
        authorSub: "qid_alice",
        kind: "post",
        caption: "No alt text",
        assets: [{ mediaType: "image", storageUri: "/v1/media-preview/carousel-1.svg" }],
      },
    });
    assert.equal(missingAlt.status, 400);
    assert.equal(missingAlt.body.code, "ALT_TEXT_REQUIRED");

    // Publish public, followers, close_friends, and surfaceToMoments=false
    await httpCall(port, "POST", "/v1/posts", {
      body: {
        id: "m_public",
        authorSub: "qid_alice",
        kind: "post",
        caption: "Public photo",
        altText: "Public sunrise photo",
        visibility: "public",
        assets: [{ mediaType: "image", storageUri: "/v1/media-preview/carousel-1.svg" }],
      },
    });
    await httpCall(port, "POST", "/v1/posts", {
      body: {
        id: "m_followers",
        authorSub: "qid_alice",
        kind: "story",
        caption: "Followers-only story",
        altText: "Followers studio clip",
        visibility: "followers",
        assets: [{ mediaType: "image", storageUri: "/v1/media-preview/story-studio.svg" }],
      },
    });
    await httpCall(port, "POST", "/v1/posts", {
      body: {
        id: "m_cf",
        authorSub: "qid_alice",
        kind: "story",
        caption: "Close-friends secret",
        altText: "Close friends poster draft",
        visibility: "close_friends",
        assets: [{ mediaType: "image", storageUri: "/v1/media-preview/story-closefriends.svg" }],
      },
    });
    await httpCall(port, "POST", "/v1/posts", {
      body: {
        id: "m_unsurfaced",
        authorSub: "qid_alice",
        kind: "post",
        caption: "Gram only, not QuantChat Moments",
        altText: "Gram-only archive photo",
        visibility: "public",
        surfaceToMoments: false,
        assets: [{ mediaType: "image", storageUri: "/v1/media-preview/post-darkroom.svg" }],
      },
    });

    // Stranger / anonymous only sees m_public
    const strangerMoments = await httpCall(port, "GET", "/v1/moments-feed?viewerSub=qid_dave_stranger");
    assert.equal(strangerMoments.status, 200);
    assert.equal(strangerMoments.body.zeroDuplicateDb, true);
    assert.equal(strangerMoments.body.aclEnforced, true);
    assert.deepEqual(
      strangerMoments.body.moments.map((m) => m.postId),
      ["m_public"],
    );

    // Follower sees m_followers + m_public (never m_cf)
    const followerMoments = await httpCall(port, "GET", "/v1/moments-feed?viewerSub=qid_bob_follower");
    assert.deepEqual(
      followerMoments.body.moments.map((m) => m.postId).sort(),
      ["m_followers", "m_public"],
    );

    // Close friend sees m_cf + m_followers + m_public
    const cfMoments = await httpCall(port, "GET", "/v1/moments-feed?viewerSub=qid_carol_cf");
    assert.deepEqual(
      cfMoments.body.moments.map((m) => m.postId).sort(),
      ["m_cf", "m_followers", "m_public"],
    );

    // Unauthorized direct read of close_friends fails closed (403)
    const forbiddenDirect = await httpCall(port, "GET", "/v1/posts/m_cf?viewerSub=qid_bob_follower");
    assert.equal(forbiddenDirect.status, 403);
    assert.equal(forbiddenDirect.body.code, "VISIBILITY_FORBIDDEN");

    // Creator Studio deduplicated reach + metrics
    await httpCall(port, "POST", "/v1/posts/m_public/engage", {
      body: { viewerSub: "qid_bob_follower", eventType: "view", watchMs: 3000 },
    });
    await httpCall(port, "POST", "/v1/posts/m_public/engage", {
      body: { viewerSub: "qid_bob_follower", eventType: "save" },
    });
    await httpCall(port, "POST", "/v1/posts/m_public/engage", {
      body: { viewerSub: "qid_carol_cf", eventType: "share" },
    });

    const studio = await httpCall(port, "GET", "/v1/creator/studio?authorSub=qid_alice");
    assert.equal(studio.body.totalViews, 1);
    assert.equal(studio.body.totalSaves, 1);
    assert.equal(studio.body.totalShares, 1);
    assert.equal(studio.body.totalReach, 2);
  } finally {
    await app.close();
  }
});

test("5. Dark-first apps/web UI serving, Story ring rail, 9:16 Reels, QuantID switcher & security headers", async () => {
  const app = createGramMediaServer({ dbPath: ":memory:", seedDemo: true });
  const { port } = await app.listen(0, "127.0.0.1");

  try {
    const html = await httpCall(port, "GET", "/");
    assert.equal(html.status, 200);
    assert.match(html.headers["content-type"], /^text\/html/);
    assert.equal(html.headers["x-frame-options"], "DENY");
    assert.equal(html.headers["x-content-type-options"], "nosniff");
    assert.match(html.headers["content-security-policy"], /default-src 'self'/);
    assert.match(html.text, /QuantGram/);
    assert.match(html.text, /story-ring-rail/);
    assert.match(html.text, /data-quant-id-switcher="true"/);
    assert.match(html.text, /Reels 9:16/);

    const css = await httpCall(port, "GET", "/styles.css");
    assert.equal(css.status, 200);
    assert.match(css.headers["content-type"], /^text\/css/);
    assert.match(css.text, /aspect-ratio:\s*9\s*\/\s*16/);
    assert.match(css.text, /--bg-canvas:\s*#000000/);

    const js = await httpCall(port, "GET", "/app.mjs");
    assert.equal(js.status, 200);
    assert.match(js.headers["content-type"], /^application\/javascript/);
    assert.match(js.text, /__QUANT_GRAM_ID__/);

    const svg = await httpCall(port, "GET", "/v1/media-preview/reel-monsoon.svg");
    assert.equal(svg.status, 200);
    assert.match(svg.headers["content-type"], /^image\/svg\+xml/);

    // Seeded demo data responds via Moments API
    const moments = await httpCall(port, "GET", "/v1/moments-feed?viewerSub=qid_sub_guest");
    assert.equal(moments.status, 200);
    assert.ok(moments.body.count >= 3);
    assert.ok(moments.body.moments.every((m) => m.visibility === "public"));
  } finally {
    await app.close();
  }
});
