/**
 * QuantGram HTTP Server (`services/gram-media`).
 *
 * Zero-dependency Node 24 ESM HTTP service (ADR-011 / ADR-031):
 *   - Media-first REST API (/v1/feed, /v1/reels, /v1/stories, /v1/posts, /v1/creator/studio)
 *   - Shared QuantID + ATProto DID identity & follow graph (/v1/identities, /v1/follows)
 *   - Ozone-compatible moderation labels (/v1/moderation/labels)
 *   - Scoped QuantChat Moments projection (/v1/moments-feed & /v1/gram/moments)
 *   - Dark-first Mobbin Instagram/Reels web preview (apps/web/)
 */

import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import { createGramMediaService } from "./service.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_WEB_ROOT = resolve(fileURLToPath(new URL("../../../apps/web", import.meta.url)));

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
]);

const PREVIEW_PALETTES = new Map([
  ["reel-monsoon", { a: "#090B14", b: "#E11D48", c: "#38BDF8", label: "9:16 REEL · MONSOON TRAM", w: 1080, h: 1920 }],
  ["reel-synth", { a: "#110B14", b: "#F59E0B", c: "#E11D48", label: "9:16 REEL · MODULAR SYNTH", w: 1080, h: 1920 }],
  ["carousel-1", { a: "#101218", b: "#F59E0B", c: "#64748B", label: "SLIDE 1/3 · LIGHTWELL", w: 1080, h: 1350 }],
  ["carousel-2", { a: "#18110E", b: "#FB7185", c: "#D97706", label: "SLIDE 2/3 · CEDAR LOUVERS", w: 1080, h: 1350 }],
  ["carousel-3", { a: "#090D16", b: "#38BDF8", c: "#E11D48", label: "SLIDE 3/3 · TWILIGHT POOL", w: 1080, h: 1350 }],
  ["post-darkroom", { a: "#0C0C0F", b: "#E5E7EB", c: "#E11D48", label: "FOLLOWERS · 35MM CONTACT", w: 1080, h: 1350 }],
  ["story-studio", { a: "#130D12", b: "#FB7185", c: "#F59E0B", label: "24H STORY · COLOR SUITE", w: 1080, h: 1920 }],
  ["story-closefriends", { a: "#06150E", b: "#22C55E", c: "#FB7185", label: "CLOSE FRIENDS · TOUR CUT", w: 1080, h: 1920 }],
]);

function applySecurityHeaders(res, isHtml = false) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    isHtml
      ? "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
      : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  );
}

function sendJson(res, status, payload) {
  applySecurityHeaders(res, false);
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(res, err) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  const code = err?.code || "INTERNAL_ERROR";
  sendJson(res, status, {
    error: code,
    code,
    message: err?.message || "Internal server error",
    ...(err?.details ? { details: err.details } : {}),
  });
}

function sendStatic(res, filePath) {
  const ext = extname(filePath);
  const contentType = MIME_TYPES.get(ext) || "application/octet-stream";
  const buf = readFileSync(filePath);
  applySecurityHeaders(res, ext === ".html");
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": buf.length,
    "cache-control": "no-cache",
  });
  res.end(buf);
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildPreviewSvg(slug) {
  const cleanSlug = slug.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 48) || "quantgram";
  const preset = PREVIEW_PALETTES.get(cleanSlug) ?? {
    a: "#0B0C12",
    b: "#E11D48",
    c: "#F59E0B",
    label: `QUANTGRAM · ${cleanSlug.toUpperCase()}`,
    w: 1080,
    h: 1350,
  };
  const { a, b, c, label, w, h } = preset;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${a}"/>
      <stop offset="55%" stop-color="#14161F"/>
      <stop offset="100%" stop-color="${b}" stop-opacity="0.45"/>
    </linearGradient>
    <radialGradient id="orb" cx="72%" cy="28%" r="55%">
      <stop offset="0%" stop-color="${c}" stop-opacity="0.58"/>
      <stop offset="100%" stop-color="${c}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#bg)"/>
  <rect width="${w}" height="${h}" fill="url(#orb)"/>
  <circle cx="${Math.round(w * 0.25)}" cy="${Math.round(h * 0.62)}" r="${Math.round(w * 0.34)}" fill="${b}" fill-opacity="0.16" stroke="${b}" stroke-opacity="0.35" stroke-width="2"/>
  <rect x="64" y="${h - 210}" width="${w - 128}" height="120" rx="20" fill="#000000" fill-opacity="0.52" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="2"/>
  <text x="104" y="${h - 140}" fill="#F8FAFC" font-family="ui-sans-serif, system-ui, sans-serif" font-size="34" font-weight="700" letter-spacing="2">${escapeXml(label)}</text>
</svg>`;
}

function readJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Request body too large");
        err.status = 413;
        err.code = "PAYLOAD_TOO_LARGE";
        rejectPromise(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolvePromise({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object");
          err.status = 400;
          err.code = "INVALID_JSON";
          return rejectPromise(err);
        }
        return resolvePromise(parsed);
      } catch {
        const err = new Error("Malformed JSON body");
        err.status = 400;
        err.code = "INVALID_JSON";
        return rejectPromise(err);
      }
    });
    req.on("error", rejectPromise);
  });
}

function resolveViewerSub(req, url) {
  const fromQuery = url.searchParams.get("viewerSub") || url.searchParams.get("viewer");
  if (fromQuery && fromQuery.trim()) return fromQuery.trim();
  const fromHeader = req.headers["x-quant-sub"];
  if (typeof fromHeader === "string" && fromHeader.trim()) return fromHeader.trim();
  return null;
}

export function createGramMediaServer(options = {}) {
  const service = options.service ?? createGramMediaService({
    dbPath: options.dbPath ?? process.env.QUANT_GRAM_DB_PATH ?? resolve(".data", "quant-gram.sqlite"),
    now: options.now,
    seedDemo: options.seedDemo ?? false,
  });
  const webRoot = resolve(options.webRoot ?? DEFAULT_WEB_ROOT);

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendError(res, err);
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://gram.quantrinity.in");
    } catch {
      return sendJson(res, 400, { error: "BAD_REQUEST", code: "BAD_REQUEST" });
    }
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/healthz") {
      return sendJson(res, 200, {
        status: "ok",
        service: "quant-gram/gram-media",
        journalMode: service.getJournalMode(),
        now: service.nowIso(),
      });
    }

    // ---- Static web preview (apps/web/) ----
    if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/styles.css" || pathname === "/app.mjs" || pathname === "/favicon.svg")) {
      const relFile = pathname === "/" ? "index.html" : pathname.slice(1);
      const target = resolve(webRoot, relFile);
      if (!target.startsWith(webRoot) || !existsSync(target)) {
        return sendJson(res, 404, { error: "NOT_FOUND", code: "NOT_FOUND" });
      }
      return sendStatic(res, target);
    }

    const previewMatch = /^\/v1\/media-preview\/([a-zA-Z0-9._-]+)\.svg$/.exec(pathname);
    if (method === "GET" && previewMatch) {
      const svg = buildPreviewSvg(previewMatch[1]);
      applySecurityHeaders(res, false);
      res.writeHead(200, {
        "content-type": "image/svg+xml; charset=utf-8",
        "content-length": Buffer.byteLength(svg),
        "cache-control": "public, max-age=300",
      });
      return res.end(svg);
    }

    // ---- Shared QuantID + ATProto Identity & Follow Graph ----
    if (method === "GET" && pathname === "/v1/identities") {
      return sendJson(res, 200, service.listIdentities());
    }

    if (method === "PUT" && pathname === "/v1/identities") {
      const body = await readJson(req);
      const identity = service.upsertIdentity(body);
      return sendJson(res, 200, { identity });
    }

    if (method === "PUT" && pathname === "/v1/follows") {
      const body = await readJson(req);
      const edge = service.setFollow(body);
      return sendJson(res, 200, { follow: edge });
    }

    // ---- Media-First Feed, Reels, Stories ----
    if (method === "GET" && pathname === "/v1/feed") {
      const viewerSub = resolveViewerSub(req, url);
      const kind = url.searchParams.get("kind") || null;
      const authorSub = url.searchParams.get("authorSub") || null;
      const limit = url.searchParams.get("limit") || 30;
      const includeBlurred = url.searchParams.get("includeBlurred") !== "false";
      const items = service.listFeed({ viewerSub, kind, authorSub, limit, includeBlurred });
      return sendJson(res, 200, {
        viewerSub: viewerSub ?? "anonymous",
        count: items.length,
        items,
      });
    }

    if (method === "GET" && pathname === "/v1/reels") {
      const viewerSub = resolveViewerSub(req, url);
      const limit = url.searchParams.get("limit") || 20;
      const reels = service.listReels({ viewerSub, limit });
      return sendJson(res, 200, {
        viewerSub: viewerSub ?? "anonymous",
        count: reels.length,
        reels,
      });
    }

    if (method === "GET" && pathname === "/v1/stories") {
      const viewerSub = resolveViewerSub(req, url);
      const authorSub = url.searchParams.get("authorSub") || null;
      const limit = url.searchParams.get("limit") || 50;
      const result = service.listStories({ viewerSub, authorSub, limit });
      return sendJson(res, 200, {
        viewerSub: viewerSub ?? "anonymous",
        count: result.stories.length,
        stories: result.stories,
        storyRings: result.storyRings,
      });
    }

    if (method === "POST" && pathname === "/v1/stories/purge-expired") {
      return sendJson(res, 200, service.purgeExpiredStories());
    }

    // ---- Media Posts CRUD & Engagement ----
    if (method === "POST" && pathname === "/v1/posts") {
      const body = await readJson(req);
      const post = service.createMediaPost(body);
      return sendJson(res, 201, { post });
    }

    const postEngageMatch = /^\/v1\/posts\/([^/]+)\/engage$/.exec(pathname);
    if (method === "POST" && postEngageMatch) {
      const postId = decodeURIComponent(postEngageMatch[1]);
      const body = await readJson(req);
      const viewerSub = body.viewerSub ?? resolveViewerSub(req, url) ?? "anonymous";
      const result = service.recordEngagement({
        postId,
        viewerSub,
        eventType: body.eventType,
        watchMs: body.watchMs,
      });
      return sendJson(res, 200, result);
    }

    const postMatch = /^\/v1\/posts\/([^/]+)$/.exec(pathname);
    if (method === "GET" && postMatch) {
      const postId = decodeURIComponent(postMatch[1]);
      const viewerSub = resolveViewerSub(req, url);
      const post = service.getPost(postId, { viewerSub });
      return sendJson(res, 200, { post });
    }

    // ---- Creator Studio Metrics ----
    if (method === "GET" && pathname === "/v1/creator/studio") {
      const authorSub = url.searchParams.get("authorSub") || null;
      return sendJson(res, 200, service.getCreatorStudioMetrics({ authorSub }));
    }

    // ---- Ozone-Compatible Moderation Labels ----
    if (method === "GET" && pathname === "/v1/moderation/labels") {
      const postId = url.searchParams.get("postId") || null;
      return sendJson(res, 200, { labels: service.listModerationLabels({ postId }) });
    }

    if (method === "POST" && pathname === "/v1/moderation/labels") {
      const body = await readJson(req);
      const result = service.applyModerationLabel(body);
      return sendJson(res, 201, result);
    }

    // ---- Scoped QuantChat Moments Feed (Zero Duplicate Content DB) ----
    if (method === "GET" && (pathname === "/v1/moments-feed" || pathname === "/v1/gram/moments")) {
      const viewerSub = resolveViewerSub(req, url);
      const ownerSub = url.searchParams.get("ownerSub") || url.searchParams.get("owner") || null;
      const limit = url.searchParams.get("limit") || 20;
      const cursor = url.searchParams.get("cursor") || null;
      return sendJson(res, 200, service.getMomentsFeed({ viewerSub, ownerSub, limit, cursor }));
    }

    return sendJson(res, 404, { error: "NOT_FOUND", code: "NOT_FOUND" });
  }

  let closed = false;

  function listen(port = 4320, host = "127.0.0.1") {
    return new Promise((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen(port, host, () => {
        server.removeListener("error", rejectPromise);
        const addr = server.address();
        resolvePromise({ port: addr.port, host, url: `http://${host}:${addr.port}` });
      });
    });
  }

  function close() {
    return new Promise((resolvePromise) => {
      if (closed) return resolvePromise();
      closed = true;
      const finish = () => {
        service.close();
        resolvePromise();
      };
      if (server.listening) {
        server.close(finish);
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      } else {
        finish();
      }
    });
  }

  return {
    server,
    service,
    listen,
    close,
  };
}
