// background.js — Bluesky AT Protocol API handler

import {
  splitText,
  shortenUrlsInText,
  buildShortenedUrlFacets,
  parseFacets,
  findMentions,
  removeMentions,
  sharedViaAttribution,
  viaAttributionIn,
  FACET_MENTION,
  extractFirstUrl,
  isPublicHttpUrl,
  isWebStoreUrl,
} from "./lib.js";
// settings.js puts its names on globalThis; readSettings, linkCardsOn and moveSettingsToSync are used here.
import "./settings.js";

const BSKY_SERVICE = "https://bsky.social";
const MAX_IMAGES = 4;
const MAX_BLOB_BYTES = 1_000_000; // Bluesky lexicon limit for embed image/thumb blobs
const THUMB_MAX_DIMENSION = 1000;

// Session cache (lives as long as the service worker)
let session = null;
// The handle and App Password the cached session was logged in with
let sessionCredentials = null;

// ─── Authentication ──────────────────────────────────────

// The authentication in flight and the credentials it is for; calls with the same credentials share it (V05)
let authenticating = null;

/**
 * Authenticate with Bluesky with the stored handle and App Password. Reuses cached session via
 * refreshSession while they are the ones it was logged in with; otherwise logs in again with them.
 * On failure, clears cache and performs fresh login with clear error messages.
 * A call shares the authentication in flight for the same credentials; with other credentials, it
 * authenticates once that one has ended.
 */
function createSession() {
  return _createSession();
}

/**
 * An error that the extension pages show in the user's language: `code` names its message in
 * ERROR_MESSAGES (shared.js), and `detail` fills the message's `{detail}`.
 */
class CodedError extends Error {
  constructor(code, detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

/** The response sent to the extension pages for a failed request. */
function errorResponse(err) {
  return { ok: false, error: err.message, code: err.code, detail: err.detail };
}

async function _createSession() {
  const { bskyHandle, bskyAppPassword } = await readSettings(["bskyHandle", "bskyAppPassword"]);

  if (!bskyHandle || !bskyAppPassword) {
    throw new CodedError("notConfigured");
  }

  return authenticate({ handle: bskyHandle, password: bskyAppPassword });
}

/** Whether `a` and `b` are the same handle and App Password. */
function sameCredentials(a, b) {
  return !!a && !!b && a.handle === b.handle && a.password === b.password;
}

/**
 * The authentication with `credentials`: the one in flight where it is for the same credentials,
 * otherwise a new one, started once the one in flight has ended.
 */
function authenticate(credentials) {
  if (authenticating && sameCredentials(authenticating.credentials, credentials)) return authenticating.promise;
  const previous = authenticating ? authenticating.promise.catch(() => {}) : Promise.resolve();
  const current = { credentials, promise: previous.then(() => refreshOrLogin(credentials)) };
  const clear = () => { if (authenticating === current) authenticating = null; };
  current.promise.then(clear, clear);
  authenticating = current;
  return current.promise;
}

/**
 * Refresh the cached session where it was logged in with `credentials`, otherwise log in with them.
 */
async function refreshOrLogin(credentials) {
  const { handle: bskyHandle, password: bskyAppPassword } = credentials;

  // A session logged in with other credentials is not reused
  if (!sameCredentials(sessionCredentials, credentials)) {
    session = null;
  }

  // Try to refresh existing session
  if (session) {
    try {
      const res = await fetch(
        `${BSKY_SERVICE}/xrpc/com.atproto.server.refreshSession`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${session.refreshJwt}` },
        }
      );
      if (res.ok) {
        session = await res.json();
        return session;
      }
      // Refresh failed — token expired or revoked
      session = null;
    } catch {
      session = null;
    }
  }

  // Fresh login
  const res = await fetch(
    `${BSKY_SERVICE}/xrpc/com.atproto.server.createSession`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        identifier: bskyHandle,
        password: bskyAppPassword,
      }),
    }
  );

  if (!res.ok) {
    session = null;
    const err = await res.json().catch(() => ({}));
    if (res.status === 401 || err.error === "AuthenticationRequired") {
      throw new CodedError("authFailed");
    }
    throw new CodedError("loginFailed", String(err.message || err.error || res.status));
  }

  session = await res.json();
  sessionCredentials = credentials;
  return session;
}

/**
 * Look a handle up. Resolves to the DID, to null when the service answers that the handle
 * does not resolve (HTTP 400), and to undefined when the service could not be asked or failed.
 */
async function lookupHandle(handle) {
  try {
    const res = await fetch(
      `${BSKY_SERVICE}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`
    );
    if (res.status === 400) return null;
    if (!res.ok) return undefined;
    const data = await res.json();
    return data.did || null;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a mention handle to a DID. Null when it does not resolve or the lookup failed.
 */
async function resolveHandle(handle) {
  return (await lookupHandle(handle)) ?? null;
}

/**
 * Remove the mentions whose handle the service says does not resolve. A mention of `via.account`
 * (compared without case) is removed with the words of the "via @name" X adds after the shared link
 * (sharedViaAttribution), when those words are `via.phrase` or `via.phrase` is null; any other mention alone.
 * A mention whose lookup failed is kept.
 * @param {string} text
 * @param {{ account: string, phrase: string|null }|null} [via] - the "via @name" of the X share page, or null
 */
async function removeUnresolvableMentions(text, via = null) {
  const mentions = findMentions(text);
  const dids = await Promise.all(mentions.map((mention) => lookupHandle(mention.handle)));
  const removed = mentions.filter((_, i) => dids[i] === null);
  const account = via?.account.toLowerCase();
  return removeMentions(
    text,
    removed.map((mention) => {
      if (!account || mention.handle.toLowerCase() !== account) return mention;
      const range = sharedViaAttribution(text, mention);
      if (!range || (via.phrase !== null && text.slice(range.start, range.end) !== via.phrase)) return mention;
      return range;
    }),
  );
}

/**
 * The "via @name" of the X share page that filled in a post: the `via` account of the earlier X web client's
 * address (any form of the phrase), or the account and the words of the phrase at the end of the new client's `text`.
 * @param {{ via?: string|null, text?: string|null }|null|undefined} share
 * @returns {{ account: string, phrase: string|null }|null}
 */
function shareVia(share) {
  if (!share) return null;
  if (share.via) return { account: share.via, phrase: null };
  return share.text ? viaAttributionIn(share.text) : null;
}

/**
 * Resolve all mention facets in parallel: replace handle placeholder with actual DID.
 * Drops unresolvable mentions silently.
 */
async function resolveMentionFacets(facets) {
  const results = await Promise.all(
    facets.map(async (facet) => {
      const mf = facet.features.find((f) => f.$type === FACET_MENTION);
      if (!mf) return facet;
      const did = await resolveHandle(mf.did);
      if (!did) return null; // drop unresolvable
      return { ...facet, features: [{ $type: FACET_MENTION, did }] };
    })
  );
  return results.filter(Boolean);
}

// ─── Blob Upload ────────────────────────────────────────

/**
 * Upload raw bytes to Bluesky via uploadBlob.
 */
async function uploadBlob(bytes, contentType, accessJwt) {
  const res = await fetch(
    `${BSKY_SERVICE}/xrpc/com.atproto.repo.uploadBlob`,
    {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        Authorization: `Bearer ${accessJwt}`,
      },
      body: bytes,
    }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new CodedError("uploadFailed", String(err.message || res.status));
  }

  return await res.json();
}

/**
 * Upload a base64-encoded image to Bluesky.
 */
async function uploadImage(base64Data, mimeType, accessJwt) {
  const raw = base64Data.replace(/^data:[^;]+;base64,/, "");
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return uploadBlob(bytes, mimeType, accessJwt);
}

/**
 * Re-encode an image into a JPEG that fits within MAX_BLOB_BYTES.
 * Uses OffscreenCanvas (available in MV3 service workers).
 * Returns Uint8Array bytes, or null if it cannot be shrunk far enough.
 */
async function downscaleToJpeg(buf, contentType) {
  try {
    const blob = new Blob([buf], { type: contentType });
    const bitmap = await createImageBitmap(blob);
    let w = bitmap.width;
    let h = bitmap.height;
    if (w > THUMB_MAX_DIMENSION || h > THUMB_MAX_DIMENSION) {
      const scale = THUMB_MAX_DIMENSION / Math.max(w, h);
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();

    // Step quality down until the encoded blob fits, or give up.
    for (const quality of [0.85, 0.7, 0.55, 0.4]) {
      const out = await canvas.convertToBlob({ type: "image/jpeg", quality });
      if (out.size <= MAX_BLOB_BYTES) {
        return new Uint8Array(await out.arrayBuffer());
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Download an image URL and upload it to Bluesky as a thumbnail blob.
 * If the source exceeds the lexicon limit, re-encode it to a JPEG that fits.
 * Does not follow redirects.
 * Returns the blob reference, or null on failure, for a redirect, or for a response that is not image/*.
 */
async function uploadThumbnail(imageUrl, accessJwt) {
  try {
    const imgRes = await fetch(imageUrl, { redirect: "error" });
    if (!imgRes.ok) return null;
    let contentType = imgRes.headers.get("content-type") || "image/jpeg";
    if (!contentType.toLowerCase().startsWith("image/")) return null;
    let bytes = new Uint8Array(await imgRes.arrayBuffer());

    if (bytes.byteLength > MAX_BLOB_BYTES) {
      const shrunk = await downscaleToJpeg(bytes, contentType);
      if (!shrunk) return null;
      bytes = shrunk;
      contentType = "image/jpeg";
    }

    const data = await uploadBlob(bytes, contentType, accessJwt);
    return data.blob;
  } catch {
    return null;
  }
}

// ─── Link Card (OGP) ───────────────────────────────────

const YOUTUBE_RE = /^https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//;
const OGP_FETCH_TIMEOUT = 5000;

/**
 * Fetch YouTube oEmbed metadata for a video URL.
 * Returns { title, author_name, thumbnail_url } or null on failure.
 */
async function fetchYouTubeOEmbed(videoUrl) {
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Decode common HTML entities (service worker has no DOMParser).
 */
function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec)));
}

/**
 * Parse OGP meta tags from an HTML string (head portion only).
 * Falls back to <title> and <meta name="description"> when OGP tags are absent.
 */
function parseOgpFromHtml(html) {
  const headEnd = html.indexOf("</head>");
  const head = headEnd > 0 ? html.slice(0, headEnd) : html.slice(0, 32768);

  const getOg = (prop) => {
    // Separate double/single quote patterns to avoid cross-quote truncation
    const re = (q) => new RegExp(
      `<meta[^>]*(?:property=${q}og:${prop}${q}[^>]*content=${q}([^${q}]*)${q}|content=${q}([^${q}]*)${q}[^>]*property=${q}og:${prop}${q})`, "i"
    );
    const m = head.match(re('"')) || head.match(re("'"));
    return m ? decodeHtmlEntities(m[1] || m[2]) : "";
  };

  let title = getOg("title");
  let description = getOg("description");
  const image = getOg("image");

  // Fallback: <title> tag
  if (!title) {
    const m = head.match(/<title[^>]*>([^<]*)<\/title>/i);
    if (m) title = decodeHtmlEntities(m[1].trim());
  }
  // Fallback: <meta name="description">
  if (!description) {
    const descRe = (q) => new RegExp(
      `<meta[^>]*(?:name=${q}description${q}[^>]*content=${q}([^${q}]*)${q}|content=${q}([^${q}]*)${q}[^>]*name=${q}description${q})`, "i"
    );
    const m = head.match(descRe('"')) || head.match(descRe("'"));
    if (m) description = decodeHtmlEntities(m[1] || m[2]);
  }

  return { title, description, image };
}

/**
 * Fetch OGP metadata from a URL.
 * Reads only the first ~32 KB (up to </head>) to minimise bandwidth.
 * Does not follow redirects; returns null for a page that redirects.
 */
async function fetchOgpMetadata(url) {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), OGP_FETCH_TIMEOUT);

    const res = await fetch(url, {
      headers: { Accept: "text/html" },
      redirect: "error",
      signal: controller.signal,
    });

    if (!res.ok) { clearTimeout(timeoutId); return null; }
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("text/html") && !ct.includes("application/xhtml")) {
      clearTimeout(timeoutId);
      return null;
    }

    // Detect charset from Content-Type header (e.g. "text/html; charset=Shift_JIS")
    const charsetMatch = ct.match(/charset=([^\s;]+)/i);
    let encoding = charsetMatch ? charsetMatch[1] : "utf-8";

    // Stream only the head portion
    const reader = res.body.getReader();
    let decoder;
    try { decoder = new TextDecoder(encoding); } catch { decoder = new TextDecoder(); }
    let html = "";
    while (html.length < 32768) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      if (html.includes("</head>")) break;
    }
    reader.cancel();
    clearTimeout(timeoutId);

    const ogp = parseOgpFromHtml(html);
    if (!ogp.title && !ogp.description && !ogp.image) return null;

    // Resolve relative og:image URL
    if (ogp.image && !ogp.image.startsWith("http")) {
      try { ogp.image = new URL(ogp.image, url).href; } catch { ogp.image = ""; }
    }

    return ogp;
  } catch {
    return null;
  }
}

/**
 * Check if the extension has host permission for a URL's origin.
 * Returns false for a Chrome Web Store URL (isWebStoreUrl).
 */
async function hasHostPermission(url) {
  if (isWebStoreUrl(url)) return false;
  try {
    const origin = new URL(url).origin + "/*";
    return await chrome.permissions.contains({ origins: [origin] });
  } catch {
    return false;
  }
}

/**
 * Build an app.bsky.embed.external for any URL.
 * Uses YouTube oEmbed as a fast path; falls back to generic OGP fetch.
 * Fetches the page and the thumbnail only when the URL passes isPublicHttpUrl and
 * hasHostPermission, without following redirects; skips them otherwise.
 * Attaches no thumbnail when `includeThumbnail` is false.
 */
async function buildLinkEmbed(url, accessJwt, includeThumbnail = true) {
  let title = "";
  let description = "";
  let imageUrl = null;

  if (YOUTUBE_RE.test(url)) {
    // YouTube oEmbed needs permission for www.youtube.com
    if (await hasHostPermission("https://www.youtube.com/")) {
      const meta = await fetchYouTubeOEmbed(url);
      if (meta) {
        title = meta.title || "";
        description = meta.author_name ? `by ${meta.author_name}` : "";
        imageUrl = meta.thumbnail_url || null;
      }
    }
  } else {
    if (isPublicHttpUrl(url) && await hasHostPermission(url)) {
      const ogp = await fetchOgpMetadata(url);
      if (ogp) {
        title = ogp.title;
        description = ogp.description;
        imageUrl = ogp.image || null;
      }
    }
  }

  const embed = {
    $type: "app.bsky.embed.external",
    external: { uri: url, title, description },
  };

  if (includeThumbnail && imageUrl && isPublicHttpUrl(imageUrl) && await hasHostPermission(imageUrl)) {
    const thumbBlob = await uploadThumbnail(imageUrl, accessJwt);
    if (thumbBlob) embed.external.thumb = thumbBlob;
  }

  return embed;
}

// ─── Post Creation ───────────────────────────────────────

/**
 * Create a single post on Bluesky.
 * @param {string} text
 * @param {Array} images - [{ base64, mimeType, alt, width, height }]; `width` / `height` go out as the embed's `aspectRatio`
 * @param {object|null} parent - { uri, cid } of parent post (for reply chain)
 * @param {object|null} root - { uri, cid } of root post (for reply chain)
 * @param {object|null} sess - pre-fetched session (avoids redundant auth in threads)
 * @param {Array} urlEntries - shortened URL entries from shortenUrlsInText
 */
async function createPost(text, images = [], parent = null, root = null, sess = null, urlEntries = []) {
  if (!sess) sess = await createSession();

  // Start independent async work in parallel: facet resolution + embed construction
  const rawFacets = parseFacets(text);
  const urlFacets = buildShortenedUrlFacets(text, urlEntries);
  const allRawFacets = [...rawFacets, ...urlFacets];
  const facetsPromise = allRawFacets.length > 0
    ? resolveMentionFacets(allRawFacets)
    : Promise.resolve([]);

  let embedPromise = Promise.resolve(null);
  if (images.length > 0) {
    embedPromise = Promise.all(
      images.slice(0, MAX_IMAGES).map((img) =>
        uploadImage(img.base64, img.mimeType, sess.accessJwt)
      )
    ).then((uploadResults) => ({
      $type: "app.bsky.embed.images",
      images: uploadResults.map((result, i) => ({
        alt: images[i].alt || "",
        image: result.blob,
        aspectRatio: { width: images[i].width, height: images[i].height },
      })),
    }));
  } else {
    const linkUrl = urlEntries.length > 0 ? urlEntries[0].original : extractFirstUrl(text);
    if (linkUrl) {
      embedPromise = readSettings(["includeLinkCard", "linkCardThumbnail"]).then(
        async (settings) =>
          (await linkCardsOn(settings))
            ? buildLinkEmbed(linkUrl, sess.accessJwt, settings.linkCardThumbnail !== false)
            : null
      ).catch(() => null);
    }
  }

  const [facets, embed] = await Promise.all([facetsPromise, embedPromise]);

  const record = {
    $type: "app.bsky.feed.post",
    text,
    createdAt: new Date().toISOString(),
  };

  if (facets.length > 0) record.facets = facets;
  if (embed) record.embed = embed;

  // Reply chain
  if (parent) {
    record.reply = {
      root: { uri: root.uri, cid: root.cid },
      parent: { uri: parent.uri, cid: parent.cid },
    };
  }

  const res = await fetch(
    `${BSKY_SERVICE}/xrpc/com.atproto.repo.createRecord`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sess.accessJwt}`,
      },
      body: JSON.stringify({
        repo: sess.did,
        collection: "app.bsky.feed.post",
        record,
      }),
    }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new CodedError("postFailed", String(err.message || res.status));
  }

  return await res.json();
}

/**
 * Post a thread to Bluesky.
 * Auto-splits posts exceeding MAX_GRAPHEMES and chains them as replies.
 * With `removeInvalidMentions` on, the mentions that do not resolve are removed from each post first
 * (removeUnresolvableMentions), before `quoteUrl` is added and the URLs are shortened. A post this leaves
 * with no text and no images is dropped, and a thread with no post left fails with `nothingToPost`.
 * @param {Array} thread - [{ text, images, quoteUrl?, share? }]; `quoteUrl` is added on a line of its own after the text.
 *   `share` ({ via, text }) is the X share page that filled in the post: its account's "via @name" at the end of the post
 *   is removed with the mention when the mention does not resolve
 */
async function postThread(thread) {
  const sess = await createSession();

  const { removeInvalidMentions } = await readSettings(["removeInvalidMentions"]);

  // Expand: shorten long URLs, then split any remaining long posts
  const expanded = [];
  for (const post of thread) {
    let source = post.text;
    if (removeInvalidMentions) {
      source = await removeUnresolvableMentions(source, shareVia(post.share));
    }
    if (post.quoteUrl) source = source ? `${source}\n${post.quoteUrl}` : post.quoteUrl;
    if (source !== post.text && !source.trim() && !post.images?.length) continue;
    const { text, urlEntries } = shortenUrlsInText(source);
    const chunks = splitText(text);
    chunks.forEach((chunk, i) => {
      let chunkUrlEntries = urlEntries;
      if (chunks.length > 1) {
        chunkUrlEntries = [];
        for (const entry of urlEntries) {
          const pos = chunk.indexOf(entry.display);
          if (pos >= 0) {
            chunkUrlEntries.push({ ...entry, charStart: pos, charEnd: pos + entry.display.length });
          }
        }
      }
      expanded.push({
        text: chunk,
        images: i === 0 ? (post.images || []) : [],
        urlEntries: chunkUrlEntries,
      });
    });
  }

  if (expanded.length === 0) throw new CodedError("nothingToPost");

  // Posts must be sequential (each needs parent URI/CID for reply chain)
  const results = [];
  let root = null;
  let parent = null;

  for (const post of expanded) {
    const result = await createPost(post.text, post.images, parent, root, sess, post.urlEntries);
    results.push(result);
    if (!root) root = result;
    parent = result;
  }

  return results;
}

// ─── Message Handler ─────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "POST_TO_BSKY") {
    // Support both legacy { text } and new { thread } format
    const thread = msg.thread || [{ text: msg.text, images: [] }];

    postThread(thread)
      .then((results) => {
        sendResponse({ ok: true, uri: results[0]?.uri, postCount: results.length });
      })
      .catch((err) => {
        sendResponse(errorResponse(err));
      });
    return true;
  }

  if (msg.type === "TEST_LOGIN") {
    createSession()
      .then((sess) =>
        sendResponse({ ok: true, handle: sess.handle, did: sess.did })
      )
      .catch((err) => sendResponse(errorResponse(err)));
    return true;
  }

  if (msg.type === "GET_STATUS") {
    readSettings(["bskyHandle", "crosspostEnabled"]).then((data) => {
      sendResponse({
        configured: !!data.bskyHandle,
        enabled: data.crosspostEnabled !== false,
        handle: data.bskyHandle || "",
      });
    });
    return true;
  }
});

// ─── Settings Migration ─────────────────────────────────

// Every start: the settings an earlier version kept in chrome.storage.local move into chrome.storage.sync,
// and a key sync refused is tried again on the next start. With nothing left to move, this is one read.
moveSettingsToSync().catch((err) => console.error("[x-to-bsky] settings not moved to sync:", err));
