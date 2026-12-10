const state = {
  identities: [],
  activeSub: "qid_sub_ananya",
  activeView: "home",
  carouselIndex: new Map(),
  revealedBlur: new Set(),
};

const VIEW_TITLES = {
  home: "Media Grid",
  reels: "Reels 9:16",
  compose: "Create Media",
  studio: "Creator Studio",
  moments: "QuantChat Moments Projection",
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-quant-sub": state.activeSub,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function showToast(msg) {
  const el = document.getElementById("status-toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, 3500);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function syncQuantIdHooks() {
  const identity = state.identities.find((i) => i.quantSub === state.activeSub);
  if (!identity) return;
  const hookEl = document.getElementById("quantid-switcher-hook");
  hookEl.dataset.quantSub = identity.quantSub;
  hookEl.dataset.quantDid = identity.did;
  hookEl.dataset.quantHandle = identity.handle;
  globalThis.__QUANT_GRAM_ID__ = {
    sub: identity.quantSub,
    did: identity.did,
    handle: identity.handle,
  };
  document.getElementById("active-avatar").textContent = identity.displayName.slice(0, 1).toUpperCase();
  document.getElementById("active-avatar").style.background = identity.avatarColor || "#E11D48";
  document.getElementById("active-did-badge").textContent = identity.did;
  document.getElementById("sidebar-did-readout").textContent = identity.did;
}

async function loadIdentities() {
  const data = await api("/v1/identities");
  state.identities = data.identities || [];
  const select = document.getElementById("quantid-switcher");
  select.replaceChildren();
  for (const id of state.identities) {
    const opt = document.createElement("option");
    opt.value = id.quantSub;
    opt.textContent = `${id.displayName} (@${id.handle})`;
    if (id.quantSub === state.activeSub) opt.selected = true;
    select.appendChild(opt);
  }
  if (!state.identities.some((i) => i.quantSub === state.activeSub) && state.identities[0]) {
    state.activeSub = state.identities[0].quantSub;
  }
  syncQuantIdHooks();
}

function openStoryModal(ring) {
  const story = ring.stories[0];
  if (!story) return;
  const dialog = document.getElementById("story-dialog");
  document.getElementById("story-modal-author").textContent = `@${ring.author.handle}`;
  const exp = story.expiresAt ? new Date(story.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "24h";
  document.getElementById("story-modal-meta").textContent = `${story.visibility} · expires ${exp}`;
  const img = document.getElementById("story-modal-img");
  img.src = story.assets[0]?.storageUri || "";
  img.alt = story.altText;
  document.getElementById("story-modal-caption").textContent = story.caption;
  dialog.showModal();
}

async function renderStories() {
  const data = await api(`/v1/stories?viewerSub=${encodeURIComponent(state.activeSub)}`);
  const rail = document.getElementById("story-ring-rail");
  rail.replaceChildren();
  const rings = data.storyRings || [];
  document.getElementById("story-count-meta").textContent = `${rings.length} active ring${rings.length === 1 ? "" : "s"}`;

  for (const ring of rings) {
    const btn = el("button", "story-ring-btn");
    btn.type = "button";
    const outer = el("span", `story-ring-outer${ring.hasCloseFriends ? " close-friends" : ""}`);
    const inner = el("span", "story-ring-inner", ring.author.displayName.slice(0, 1).toUpperCase());
    inner.style.background = ring.author.avatarColor || "#16181c";
    outer.appendChild(inner);
    btn.appendChild(outer);
    btn.appendChild(el("span", "story-ring-handle", ring.author.handle.split(".")[0]));
    btn.addEventListener("click", () => openStoryModal(ring));
    rail.appendChild(btn);
  }
}

async function engage(postId, eventType) {
  await api(`/v1/posts/${encodeURIComponent(postId)}/engage`, {
    method: "POST",
    body: JSON.stringify({ viewerSub: state.activeSub, eventType }),
  });
  await refreshAll();
}

async function applyLabel(postId, val) {
  await api("/v1/moderation/labels", {
    method: "POST",
    body: JSON.stringify({ postId, val, reason: `Preview moderation: ${val}` }),
  });
  showToast(`Applied Ozone label "${val}" to ${postId}`);
  await refreshAll();
}

async function renderGridFeed() {
  const data = await api(`/v1/feed?viewerSub=${encodeURIComponent(state.activeSub)}`);
  const grid = document.getElementById("media-grid");
  grid.replaceChildren();

  for (const post of data.items || []) {
    const card = el("article", "media-card");

    const head = el("div", "media-card-head");
    const authorMeta = el("div", "author-meta");
    const dot = el("span", "author-dot", post.author.displayName.slice(0, 1).toUpperCase());
    dot.style.background = post.author.avatarColor || "#E11D48";
    const nameWrap = el("div");
    nameWrap.appendChild(el("div", "author-handle", `@${post.author.handle}`));
    nameWrap.appendChild(el("div", "alt-meta", post.visibility));
    authorMeta.appendChild(dot);
    authorMeta.appendChild(nameWrap);
    head.appendChild(authorMeta);
    head.appendChild(el("span", "kind-chip", post.kind));
    card.appendChild(head);

    const frame = el("div", `media-frame${post.aspectRatio === "9:16" ? " ratio-9-16" : ""}`);
    const isBlurred = post.moderation?.mediaMasked && !state.revealedBlur.has(post.id);
    if (isBlurred) frame.classList.add("is-blurred");

    const idx = state.carouselIndex.get(post.id) ?? 0;
    const asset = post.assets[idx] || post.assets[0];
    const img = document.createElement("img");
    img.src = asset?.posterUri || asset?.storageUri || "";
    img.alt = asset?.altText || post.altText;
    frame.appendChild(img);

    if (isBlurred) {
      const overlay = el("div", "blur-overlay");
      overlay.appendChild(el("strong", null, "Sensitive Media (Ozone Blur)"));
      const revealBtn = el("button", "btn-action", "Reveal Media");
      revealBtn.type = "button";
      revealBtn.addEventListener("click", () => {
        state.revealedBlur.add(post.id);
        renderGridFeed();
      });
      overlay.appendChild(revealBtn);
      frame.appendChild(overlay);
    }

    if (post.assets.length > 1) {
      const ctrls = el("div", "carousel-controls");
      const prevBtn = el("button", "slide-pill", "Prev");
      prevBtn.type = "button";
      prevBtn.addEventListener("click", () => {
        state.carouselIndex.set(post.id, (idx - 1 + post.assets.length) % post.assets.length);
        renderGridFeed();
      });
      const countPill = el("span", "slide-pill", `${idx + 1}/${post.assets.length}`);
      const nextBtn = el("button", "slide-pill", "Next");
      nextBtn.type = "button";
      nextBtn.addEventListener("click", () => {
        state.carouselIndex.set(post.id, (idx + 1) % post.assets.length);
        renderGridFeed();
      });
      ctrls.appendChild(prevBtn);
      ctrls.appendChild(countPill);
      ctrls.appendChild(nextBtn);
      frame.appendChild(ctrls);
    }
    card.appendChild(frame);

    const body = el("div", "media-card-body");
    const actions = el("div", "action-row");
    const likeBtn = el("button", "btn-action", `Like ${post.metrics.likes}`);
    likeBtn.type = "button";
    likeBtn.addEventListener("click", () => engage(post.id, "like"));
    const saveBtn = el("button", "btn-action", `Save ${post.metrics.saves}`);
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => engage(post.id, "save"));
    const shareBtn = el("button", "btn-action", `Share ${post.metrics.shares}`);
    shareBtn.type = "button";
    shareBtn.addEventListener("click", () => engage(post.id, "share"));
    const blurBtn = el("button", "btn-mod", "Ozone Blur");
    blurBtn.type = "button";
    blurBtn.addEventListener("click", () => applyLabel(post.id, "blur"));
    actions.appendChild(likeBtn);
    actions.appendChild(saveBtn);
    actions.appendChild(shareBtn);
    actions.appendChild(blurBtn);
    body.appendChild(actions);

    body.appendChild(el("p", "caption-text", post.caption));
    body.appendChild(el("div", "alt-meta", `ALT: ${post.altText}`));
    card.appendChild(body);
    grid.appendChild(card);
  }
}

async function renderReels() {
  const data = await api(`/v1/reels?viewerSub=${encodeURIComponent(state.activeSub)}`);
  const stage = document.getElementById("reels-stage");
  stage.replaceChildren();

  for (const reel of data.reels || []) {
    const card = el("article", "reel-card");
    const img = document.createElement("img");
    img.src = reel.assets[0]?.posterUri || reel.assets[0]?.storageUri || "";
    img.alt = reel.altText;
    card.appendChild(img);

    const overlay = el("div", "reel-overlay");
    const top = el("div", "reel-top");
    top.appendChild(el("span", "lexicon-pill", "9:16 REEL"));
    top.appendChild(el("span", "kind-chip", `${Math.round((reel.durationMs || 15000) / 1000)}s`));
    overlay.appendChild(top);

    const bottom = el("div", "reel-bottom");
    bottom.appendChild(el("strong", null, `@${reel.author.handle}`));
    bottom.appendChild(el("p", "caption-text", reel.caption));
    if (reel.audioTrack) {
      bottom.appendChild(el("span", "audio-pill", `Audio: ${reel.audioTrack}`));
    }
    const row = el("div", "action-row");
    const vBtn = el("button", "btn-action", `Views ${reel.metrics.views}`);
    vBtn.type = "button";
    vBtn.addEventListener("click", () => engage(reel.id, "view"));
    const sBtn = el("button", "btn-action", `Saves ${reel.metrics.saves}`);
    sBtn.type = "button";
    sBtn.addEventListener("click", () => engage(reel.id, "save"));
    row.appendChild(vBtn);
    row.appendChild(sBtn);
    bottom.appendChild(row);

    overlay.appendChild(bottom);
    card.appendChild(overlay);
    stage.appendChild(card);
  }
}

async function renderStudio() {
  const data = await api(`/v1/creator/studio?authorSub=${encodeURIComponent(state.activeSub)}`);
  const kpis = document.getElementById("studio-kpis");
  kpis.replaceChildren();

  const metrics = [
    ["Total Views", data.totalViews],
    ["Account Reach", data.totalReach],
    ["Saves", data.totalSaves],
    ["Shares", data.totalShares],
    ["Save Rate", `${data.saveRatePct}%`],
  ];
  for (const [label, value] of metrics) {
    const card = el("div", "kpi-card");
    card.appendChild(el("div", "kpi-label", label));
    card.appendChild(el("div", "kpi-val", value));
    kpis.appendChild(card);
  }

  const tbody = document.getElementById("studio-tbody");
  tbody.replaceChildren();
  for (const p of data.posts || []) {
    const tr = document.createElement("tr");
    tr.appendChild(el("td", null, p.caption || p.id));
    tr.appendChild(el("td", null, p.kind));
    tr.appendChild(el("td", null, p.visibility));
    tr.appendChild(el("td", null, p.metrics.views));
    tr.appendChild(el("td", null, p.metrics.reachAccounts));
    tr.appendChild(el("td", null, p.metrics.saves));
    tr.appendChild(el("td", null, p.metrics.shares));
    tbody.appendChild(tr);
  }
}

async function renderMoments() {
  const data = await api(`/v1/moments-feed?viewerSub=${encodeURIComponent(state.activeSub)}`);
  document.getElementById("moments-acl-badge").textContent =
    `ACL: ENFORCED · ${data.count} VISIBLE · ZERO DUPLICATE DB`;
  const grid = document.getElementById("moments-grid");
  grid.replaceChildren();

  for (const m of data.moments || []) {
    const card = el("article", "moment-card");
    card.appendChild(el("div", "author-handle", `@${m.author.handle} · ${m.kind}`));
    card.appendChild(el("span", "kind-chip", m.visibility));
    card.appendChild(el("p", "caption-text", m.caption));
    card.appendChild(el("div", "did-readout", m.atUri));
    grid.appendChild(card);
  }
}

function setActiveView(view) {
  state.activeView = view;
  document.getElementById("view-heading").textContent = VIEW_TITLES[view] || "QuantGram";
  for (const btn of document.querySelectorAll("[data-view]")) {
    btn.classList.toggle("active", btn.dataset.view === view);
  }
  for (const panel of document.querySelectorAll(".view-panel")) {
    const isMatch = panel.id === `view-${view}`;
    panel.hidden = !isMatch;
    panel.classList.toggle("active", isMatch);
  }
}

async function refreshAll() {
  await Promise.all([
    renderStories(),
    renderGridFeed(),
    renderReels(),
    renderStudio(),
    renderMoments(),
  ]);
}

function wireEvents() {
  for (const btn of document.querySelectorAll("[data-view]")) {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  }

  document.getElementById("quantid-switcher").addEventListener("change", async (evt) => {
    state.activeSub = evt.target.value;
    syncQuantIdHooks();
    showToast(`Switched QuantID to ${state.activeSub}`);
    await refreshAll();
  });

  document.getElementById("story-modal-close").addEventListener("click", () => {
    document.getElementById("story-dialog").close();
  });

  document.getElementById("composer-form").addEventListener("submit", async (evt) => {
    evt.preventDefault();
    const kind = document.getElementById("compose-kind").value;
    const visibility = document.getElementById("compose-visibility").value;
    const caption = document.getElementById("compose-caption").value;
    const altText = document.getElementById("compose-alt").value;
    const audioTrack = document.getElementById("compose-audio").value;
    const surfaceToMoments = document.getElementById("compose-surface").checked;

    const assets =
      kind === "carousel"
        ? [
            { mediaType: "image", storageUri: "/v1/media-preview/carousel-1.svg" },
            { mediaType: "image", storageUri: "/v1/media-preview/carousel-2.svg" },
          ]
        : kind === "reel"
          ? [{ mediaType: "video", storageUri: "/v1/media-preview/reel-monsoon.svg", posterUri: "/v1/media-preview/reel-monsoon.svg", width: 1080, height: 1920 }]
          : [{ mediaType: "image", storageUri: "/v1/media-preview/story-studio.svg", width: 1080, height: kind === "story" ? 1920 : 1350 }];

    await api("/v1/posts", {
      method: "POST",
      body: JSON.stringify({
        authorSub: state.activeSub,
        kind,
        caption,
        altText,
        visibility,
        audioTrack: audioTrack || undefined,
        surfaceToMoments,
        assets,
      }),
    });

    document.getElementById("composer-form").reset();
    document.getElementById("compose-surface").checked = true;
    showToast(`Published ${kind} record to ATProto graph`);
    setActiveView(kind === "reel" ? "reels" : "home");
    await refreshAll();
  });
}

await loadIdentities();
wireEvents();
await refreshAll();
