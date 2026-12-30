// content.js — Runs on x.com / twitter.com
// Observes the post button click and sends text + images to background for Bluesky cross-posting.
// Selectors, translate and errorText come from shared.js; readSettings, settingChanges
// and localCopyChanges come from settings.js (both loaded before this file).

(() => {
  "use strict";

  const TOAST_DURATION = 4000;
  const MIN_IMAGE_PX = 80;       // skip images smaller than this (icons, emoji), unless shown from a blob: URL
  const PARENT_WALK_DEPTH = 10;  // levels to walk up from textarea to find compose block
  const STATUS_URL_RE = /https?:\/\/(x\.com|twitter\.com)\/[^/]+\/status\/\d+/;
  const STATUS_PAGE_RE = /\/status\/\d+/;
  // The path of a post on X, as the quoted post's `permalink` in the quote composer's history entry gives it
  const POST_PATH_RE = /^\/\w+\/status\/\d+$/;
  // The quoted post's card in the quote dialog of the earlier X web client, which has no link
  const QUOTED_CARD_SELECTOR = '[data-testid="attachments"] [data-testid="User-Name"]';
  const REPLY_TWEET_SELECTOR = '[data-testid="tweet"]';
  // The pages X opens for a share link (x.com/intent/post?text=…&url=…&via=…) and composes on, the new X web
  // client's reply composer included (/compose/post?in_reply_to=…)
  const SHARE_PAGE_RE = /^\/(intent\/(post|tweet)|compose\/post)\/?$/;
  // The largest post id the new X web client's compose page takes as in_reply_to (2^63 - 1)
  const MAX_POST_ID = 9223372036854775807n;
  // The new X web client's compose page, where it also opens its edit dialog (/compose/post?edit_tweet_id=…) and a
  // scheduled post (/compose/post?scheduled_tweet_id=…)
  const COMPOSE_PAGE_RE = /^\/compose\/post\/?$/;
  // The icon of the new X web client's scheduled-time button in a compose, also held by its toolbar's schedule button
  const SCHEDULE_ICON_SELECTOR = '[data-icon="icon-calendar-schedule"]';
  // The earlier X web client's scheduled-time button in a compose ("Will send on …")
  const SCHEDULED_INDICATOR_SELECTOR = '[data-testid="scheduledTweetIndicator"]';
  // The media picker of the new X web client's compose toolbar ("Add media"), rendered even when the toolbar folds the
  // button into its menu; a poll choice's image input has no `multiple`
  const MEDIA_PICKER_SELECTOR = 'input[type="file"][multiple]';
  const DRAFT_EDITOR_SELECTOR = ".DraftEditor-root";

  let enabled = true;
  let configured = false;
  let includeQuoteUrl = false;
  let postReplies = false;
  let selectors = { ...DEFAULT_SELECTORS };

  const i18n = {
    ja: {
      reloadPage: "Bluesky: ページを再読み込みしてください",
      noText: "Bluesky: 投稿のテキストが見つかりません。設定画面でセレクターを確認してください。",
      extensionError: "Bluesky: 拡張のエラー",
      posted: "Bluesky: 投稿しました",
      postedThread: "Bluesky: スレッドを投稿しました ({count} 件)",
      unknownError: "不明なエラー",
      badgeTitle: "Bluesky クロスポスト: ON",
    },
    en: {
      reloadPage: "Bluesky: please reload this page",
      noText: "Bluesky: no text found in the post. Check the selectors in the extension settings.",
      extensionError: "Bluesky: extension error",
      posted: "Bluesky: posted",
      postedThread: "Bluesky: posted thread ({count} posts)",
      unknownError: "unknown error",
      badgeTitle: "Bluesky crosspost: ON",
    },
  };

  const SETTING_KEYS = ["customSelectors", "includeQuoteUrl", "postReplies", "bskyHandle", "crosspostEnabled"];
  // How many changes each setting has had: a read takes a setting only where none arrived while it was out
  const changeCounts = {};

  /**
   * Take `values` (setting key → stored value, undefined where it is not stored) as the settings, and add
   * or remove the badges where they depend on them. This is the one place stored values become the page's state.
   */
  function takeSettings(values) {
    if ("crosspostEnabled" in values) enabled = values.crosspostEnabled !== false;
    if ("bskyHandle" in values) configured = !!values.bskyHandle;
    if ("includeQuoteUrl" in values) includeQuoteUrl = !!values.includeQuoteUrl;
    if ("postReplies" in values) postReplies = !!values.postReplies;
    if ("customSelectors" in values) {
      selectors = resolveSelectors(values.customSelectors);
      removeBadges();
    }
    if ("crosspostEnabled" in values || "bskyHandle" in values || "customSelectors" in values) {
      syncBadges();
    }
  }

  /** Read `keys` and take them, except the ones a change arrived for while the read was out. */
  function readAndTake(keys) {
    const counts = keys.map((key) => changeCounts[key] || 0);
    return readSettings(keys).then((data) => {
      const unchanged = keys.filter((key, i) => (changeCounts[key] || 0) === counts[i]);
      takeSettings(Object.fromEntries(unchanged.map((key) => [key, data[key]])));
    });
  }

  // Load all settings from storage, read directly so the service worker need not start
  readAndTake(SETTING_KEYS);

  // Keep state in sync when the settings change from any context (popup, options, or another Chrome
  // through Chrome sync). Each setting's change counts in the area it is kept in (settingChanges). A synced
  // setting's change in chrome.storage.local is to the copy an earlier version kept there: the setting is
  // read again, which gives sync's value where sync holds one. Both count as a change for a read already out.
  chrome.storage.onChanged.addListener((areaChanges, areaName) => {
    const changes = Object.entries(settingChanges(areaChanges, areaName)).filter(([key]) => SETTING_KEYS.includes(key));
    const copies = localCopyChanges(areaChanges, areaName).filter((key) => SETTING_KEYS.includes(key));
    for (const key of [...changes.map(([key]) => key), ...copies]) changeCounts[key] = (changeCounts[key] || 0) + 1;
    takeSettings(Object.fromEntries(changes.map(([key, change]) => [key, change.newValue])));
    if (copies.length) readAndTake(copies);
  });

  // ─── Toast ───────────────────────────────────────────────

  /**
   * Show the result of the Bluesky post: success in blue with the check icon, or an error in red. The messages are
   * in Japanese or English by UI_LANG (translate), an error of background.js by its code (errorText).
   */
  function showToast(message, isError = false) {
    const existing = document.getElementById("xtobsky-toast");
    if (existing) existing.remove();

    const toast = document.createElement("div");
    toast.id = "xtobsky-toast";
    toast.className = `xtobsky-toast ${isError ? "xtobsky-toast--error" : "xtobsky-toast--success"}`;
    toast.textContent = message;
    if (!isError) toast.appendChild(createIcon("check"));
    document.body.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add("xtobsky-toast--visible"));

    setTimeout(() => {
      toast.classList.remove("xtobsky-toast--visible");
      setTimeout(() => toast.remove(), 300);
    }, TOAST_DURATION);
  }

  // ─── DOM Helpers ─────────────────────────────────────────

  /**
   * Return the nearest independently composed form or dialog, or the inline page. That form or dialog owns the post
   * button and the editors in it, whatever selectors find them; an inline post button outside both takes nothing that
   * is inside a form or a dialog. The new X web client draws each post of a thread in a native compose form of its own,
   * all in the compose dialog, with the post button ("Post all") in the focused post's form only. A native compose form
   * in a thread dialog (isThreadDialog) belongs to that dialog, which is then the thread's compose; native compose
   * forms that each hold a toolbar stay apart.
   */
  function composeRoot(el) {
    const owner = el.closest('form, [role="dialog"]');
    if (owner?.matches(NATIVE_COMPOSE_SELECTOR)) {
      const dialog = owner.parentElement?.closest('[role="dialog"]');
      if (dialog && isThreadDialog(dialog)) return dialog;
    }
    return owner || document;
  }

  /**
   * Whether `dialog` holds a thread of the new X web client: two or more native compose forms whose nearest dialog it
   * is, and one compose toolbar among them. That client renders the toolbar, with its post button, only in the focused
   * post's form of a thread, and drafts sent apart each have one; the toolbar is told by its media picker
   * (MEDIA_PICKER_SELECTOR), not by the post button selectors, so their custom values do not decide it.
   */
  function isThreadDialog(dialog) {
    const forms = [...dialog.querySelectorAll(NATIVE_COMPOSE_SELECTOR)]
      .filter((form) => form.parentElement?.closest('[role="dialog"]') === dialog);
    return forms.length >= 2 && forms.filter((form) => form.querySelector(MEDIA_PICKER_SELECTOR)).length === 1;
  }

  /** Whether `root` is a native compose form, or a dialog that holds a thread of the new X web client. */
  function isNativeCompose(root) {
    if (root === document) return false;
    return root.matches(NATIVE_COMPOSE_SELECTOR) || (root.matches('[role="dialog"]') && isThreadDialog(root));
  }

  /**
   * Find the editors of the clicked compose once each, in document order. With the default textarea selector, a native
   * compose takes its native textareas, those of every post's form for a thread. Otherwise the selector is looked up with
   * `${n}` counted up from 0, or once when it has no `${n}`. In a selector list that has branches of both kinds, an editor
   * that more than one of them finds counts once.
   */
  function composeEditors(root) {
    const select = (selector) => [...root.querySelectorAll(selector)].filter((el) => composeRoot(el) === root);
    if (isNativeCompose(root) && selectors.tweetTextarea === DEFAULT_SELECTORS.tweetTextarea) {
      return select(NATIVE_EDITOR_SELECTOR);
    }
    if (!selectors.tweetTextarea.includes("${n}")) return select(selectors.tweetTextarea);
    const editors = new Set();
    for (let n = 0; ; n++) {
      const before = editors.size;
      select(selectors.tweetTextarea.replaceAll("${n}", String(n))).forEach((editor) => editors.add(editor));
      // An unindexed branch can have found the next numbered editor already.
      if (editors.size === before && n >= editors.size) break;
    }
    return [...editors].sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  }

  /**
   * Find nearby media without crossing another editor or compose boundary. A post of the new X web client's thread
   * keeps its media in its own form, so the search stays in that form when the thread's dialog is the compose.
   */
  function findComposeContainer(el, root, editors) {
    const form = el.closest("form");
    const boundary = form && form !== root && root.contains(form) && form.matches(NATIVE_COMPOSE_SELECTOR) ? form : root;
    let container = el;
    for (let depth = 0; container !== boundary && container.parentElement; depth++) {
      const parent = container.parentElement;
      if (root === document && (depth >= PARENT_WALK_DEPTH || parent === document.body)) break;
      if (editors.some((editor) => editor !== el && parent.contains(editor))) break;
      container = parent;
    }
    return container;
  }

  // ─── Text Extraction ────────────────────────────────────

  /**
   * Extract text from a single compose textarea by index.
   * Returns null if the textarea does not exist.
   */
  function extractTextAt(index, editors) {
    const textarea = editors[index];
    if (!textarea) return null;
    return readEditorText(textarea);
  }

  /**
   * Read a native textarea's live value, or the DraftJS blocks in document order, each the text of its leaves
   * (selectors.textSpan) joined as they are, a block without leaves as an empty line, and the blocks joined
   * with "\n". Without blocks, its leaves joined as they are.
   */
  function readEditorText(root) {
    if (root instanceof HTMLTextAreaElement) return root.value.trim();
    // Group spans by their parent block to preserve line breaks correctly.
    // DraftJS splits inline entities (hashtags, mentions, URLs) into separate
    // <span data-text="true"> within the same block — these must be concatenated
    // without newlines. Only different blocks represent actual line breaks.
    const blocks = root.querySelectorAll("[data-block]");
    if (blocks.length > 0) {
      return Array.from(blocks)
        .map((block) => {
          const spans = block.querySelectorAll(selectors.textSpan);
          return Array.from(spans).map((s) => s.textContent).join("");
        })
        .join("\n")
        .trim();
    }

    // Fallback: no block structure found
    const spans = root.querySelectorAll(selectors.textSpan);
    if (spans.length > 0) {
      return Array.from(spans)
        .map((el) => el.textContent)
        .join("")
        .trim();
    }
    return "";
  }

  // ─── Image Extraction ───────────────────────────────────

  /**
   * Capture an <img> element to a base64 data-URL via canvas.
   * Returns null on failure (e.g. tainted canvas for cross-origin images).
   */
  const MAX_IMAGE_DIMENSION = 2048; // downscale large images to limit message size (V07)

  /**
   * Calculate the visible source rectangle of an image shown with object-fit: cover; the whole image otherwise.
   * Returns { sx, sy, sw, sh } — the portion of the natural image that is visible.
   * The calculation is a mirror of calcCoverRect in lib.js, which test/lib.test.js tests.
   */
  function getVisibleRect(img) {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const dw = img.clientWidth;
    const dh = img.clientHeight;
    if (!dw || !dh) return { sx: 0, sy: 0, sw: nw, sh: nh };

    const style = getComputedStyle(img);
    if (style.objectFit !== "cover") return { sx: 0, sy: 0, sw: nw, sh: nh };

    const scale = Math.max(dw / nw, dh / nh);
    const sw = Math.max(1, Math.round(dw / scale));
    const sh = Math.max(1, Math.round(dh / scale));

    const parts = style.objectPosition.split(/\s+/);
    let px = parseFloat(parts[0]) / 100;
    let py = parseFloat(parts[1] || parts[0]) / 100;
    if (isNaN(px)) px = 0.5;
    if (isNaN(py)) py = 0.5;

    const sx = Math.max(0, Math.round((nw - sw) * px));
    const sy = Math.max(0, Math.round((nh - sh) * py));
    return { sx, sy, sw, sh };
  }

  function captureImageToBase64(img) {
    try {
      if (!img.naturalWidth || !img.naturalHeight) return null;
      const { sx, sy, sw, sh } = getVisibleRect(img);
      let w = sw;
      let h = sh;
      if (w > MAX_IMAGE_DIMENSION || h > MAX_IMAGE_DIMENSION) {
        const scale = MAX_IMAGE_DIMENSION / Math.max(w, h);
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
      return { base64: canvas.toDataURL("image/jpeg", 0.92), width: w, height: h };
    } catch {
      return null;
    }
  }

  /**
   * Synchronously extract attached images for a given compose index.
   * Walks up from the textarea to find nearby <img> elements, filtering out avatars, and icons by size. An image
   * shown from a blob: URL, as X shows a file the user attaches (the earlier X web client's
   * `[data-testid="attachments"]`), is taken whatever its size. `width` / `height` of each are its captured size.
   */
  function extractImagesAt(index, root, editors) {
    const textarea = editors[index];
    if (!textarea) return [];

    const container = findComposeContainer(textarea, root, editors);
    const imgs = [...container.querySelectorAll("img")].filter((img) => composeRoot(img) === root);
    const results = [];

    for (const img of imgs) {
      const attached = img.src.startsWith("blob:");
      if (!attached && (img.naturalWidth < MIN_IMAGE_PX || img.naturalHeight < MIN_IMAGE_PX)) continue;
      if (img.closest('[data-testid*="avatar" i], .x-avatar')) continue;

      const captured = captureImageToBase64(img);
      if (captured) {
        results.push({ base64: captured.base64, width: captured.width, height: captured.height, mimeType: "image/jpeg", alt: img.alt || "" });
      }
      if (results.length >= 4) break;
    }

    return results;
  }

  // ─── Quote Tweet URL Extraction ─────────────────────────

  /**
   * Extract the URL of a quoted tweet from the compose area: from the configurable quoteTweetLink selector, else from
   * the history entry for a compose in a dialog that shows the quoted post's card, else from a status link near the
   * editor. Returns the quoted post URL or null.
   */
  function extractQuoteUrl(root, editors) {
    // The URL goes with the first post: in a thread of the new X web client, look in that post's own form only
    const first = editors[0]?.closest("form");
    const scope = first && first !== root && root.contains(first) && first.matches(NATIVE_COMPOSE_SELECTOR) ? first : root;

    // Try the configurable selector first
    const link = [...scope.querySelectorAll(selectors.quoteTweetLink)].find((el) => composeRoot(el) === root);
    if (link) {
      const match = link.href.match(STATUS_URL_RE);
      if (match) return match[0];
    }

    // The earlier X web client shows the quoted post's card in its quote dialog without a link or a status id, and keeps
    // the post in the history entry. The entry is taken only for a compose in a dialog that shows that card
    if (root !== document && root.closest('[role="dialog"]') &&
        [...scope.querySelectorAll(QUOTED_CARD_SELECTOR)].some((el) => composeRoot(el) === root)) {
      const quoted = quotedStatusUrl();
      if (quoted) return quoted;
    }

    // Fallback: look for any status link near the compose area
    const textarea = editors[0];
    if (!textarea) return null;

    const container = findComposeContainer(textarea, root, editors);
    const links = container.querySelectorAll('a[href*="/status/"]');
    for (const a of links) {
      if (composeRoot(a) !== root) continue;
      const m = a.href.match(STATUS_URL_RE);
      if (m) return m[0];
    }

    return null;
  }

  /**
   * The X link of the post the quote composer quotes, from the history entry X opens it with (/compose/post):
   * `history.state.state.quotedStatus`, by its `permalink`, or else by its author's `user.screen_name` and its
   * `id_str`. Null when the entry holds no quoted post, as with a reply or a new post.
   * @returns {string|null}
   */
  function quotedStatusUrl() {
    const quoted = history.state?.state?.quotedStatus;
    if (!quoted || typeof quoted !== "object") return null;
    const author = quoted.user?.screen_name;
    const paths = [quoted.permalink];
    if (typeof author === "string" && typeof quoted.id_str === "string") paths.push(`/${author}/status/${quoted.id_str}`);
    const path = paths.find((p) => typeof p === "string" && POST_PATH_RE.test(p));
    return path ? `https://x.com${path}` : null;
  }

  // ─── Reply Detection ────────────────────────────────────

  /**
   * Whether the page's address names a post to reply to: `in_reply_to` holding a post id, a decimal number from 1 to
   * 2^63 - 1, as the new X web client's compose page takes it. That page composes a new post for any other value,
   * an empty one included.
   */
  function addressNamesReplyTarget() {
    const id = new URLSearchParams(location.search).get("in_reply_to");
    if (!id || !/^\d+$/.test(id)) return false;
    const value = BigInt(id);
    return value > 0n && value <= MAX_POST_ID;
  }

  /**
   * Whether the page is the new X web client's edit dialog of an existing post: /compose/post with `edit_tweet_id`
   * in the address, which that client takes as an edit whatever its value. Like the reply address, it counts for any
   * compose on the page.
   */
  function isEditContext() {
    return COMPOSE_PAGE_RE.test(location.pathname) && new URLSearchParams(location.search).has("edit_tweet_id");
  }

  /**
   * Whether the post is scheduled, which X sends later. The earlier X web client shows its scheduled-time button
   * (SCHEDULED_INDICATOR_SELECTOR) in the clicked compose and keeps its post button. The new X web client reopens a
   * scheduled post at /compose/post with `scheduled_tweet_id` (whatever its value), or, once a time is set, shows its
   * scheduled-time button in the clicked compose: a button without an aria-label that holds the schedule icon (the
   * toolbar's schedule button holds the same icon and has an aria-label).
   */
  function isScheduledContext(root) {
    if (COMPOSE_PAGE_RE.test(location.pathname) && new URLSearchParams(location.search).has("scheduled_tweet_id")) return true;
    if ([...root.querySelectorAll(SCHEDULED_INDICATOR_SELECTOR)].some((el) => composeRoot(el) === root)) return true;
    return [...root.querySelectorAll(SCHEDULE_ICON_SELECTOR)].some((icon) => {
      const button = icon.closest("button");
      return button !== null && !button.hasAttribute("aria-label") && composeRoot(button) === root;
    });
  }

  /**
   * Detect whether the active compose is a reply to an existing post.
   * - Address: the new X web client opens its reply composer at /compose/post?in_reply_to=<post id>, and an X
   *   share link takes in_reply_to too (x.com/intent/post?in_reply_to=…). That client renders no [data-testid="tweet"]
   *   for the post replied to, which the modal check reads. The address belongs to the page, not to the clicked
   *   compose; it counts for any compose there, since leaving a post out of Bluesky is the lesser mistake. An address
   *   without a post id there leaves the decision to the checks below.
   * - Modal: a reply modal renders the source tweet above the composer, whereas
   *   a quote modal embeds it as a quoteTweet and a new-post modal has neither.
   *   The modal is the clicked button's, whichever way the text is extracted.
   * - Inline: an inline composer on a /status/ page is an inline reply
   *   (the home/profile inline composer is not on a /status/ page).
   */
  function isReplyContext(root, button) {
    if (SHARE_PAGE_RE.test(location.pathname) && addressNamesReplyTarget()) return true;
    const dialog = button.closest('[role="dialog"]');
    if (dialog) {
      // Dialog-level context may sit above the form; ignore context inside other forms.
      const belongsToCompose = (el) => composeRoot(el) === root ||
        (!el.closest("form") && el.closest('[role="dialog"]') === dialog);
      if ([...dialog.querySelectorAll(selectors.quoteTweetLink)].some(belongsToCompose)) return false;
      return [...dialog.querySelectorAll(REPLY_TWEET_SELECTOR)].some(belongsToCompose);
    }
    return STATUS_PAGE_RE.test(location.pathname);
  }

  // ─── Thread Extraction ──────────────────────────────────

  /**
   * Extract the full compose thread: all textareas (thread posts) + their images.
   * Synchronous — must complete before X clears the compose area.
   */
  function extractComposeThread(root, editors) {
    const posts = [];
    let index = 0;

    while (true) {
      const text = extractTextAt(index, editors);
      if (text === null) break;
      const images = extractImagesAt(index, root, editors);
      posts.push({ text, images });
      index++;
    }

    // Fallback: DraftJS editor (legacy X UI). Each DraftJS editor the fallback selector finds elements in is
    // read with readEditorText, as a textarea is; an element outside any editor is read itself, or else is its
    // text. The editors are joined with "\n"
    if (posts.length === 0) {
      const fallbackEditors = [];
      for (const el of root.querySelectorAll(selectors.fallbackEditor)) {
        if (composeRoot(el) !== root) continue;
        const enclosing = el.closest(DRAFT_EDITOR_SELECTOR);
        const editor = enclosing && root.contains(enclosing) ? enclosing : el;
        if (!fallbackEditors.includes(editor)) fallbackEditors.push(editor);
      }
      const text = fallbackEditors
        .map((editor) => readEditorText(editor) || (editor.matches(DRAFT_EDITOR_SELECTOR) ? "" : editor.textContent.trim()))
        .filter(Boolean)
        .join("\n");
      if (text) posts.push({ text, images: [] });
    }

    // The share page goes with the first post of the compose, the one X filled in, before empty posts are dropped
    const share = posts.length > 0 ? extractShare() : null;
    if (share) posts[0].share = share;

    const filtered = posts.filter((p) => p.text || p.images.length > 0);

    // The quoted tweet URL goes with the first post if enabled; background.js adds it after the text
    if (includeQuoteUrl && filtered.length > 0) {
      const quoteUrl = extractQuoteUrl(root, editors);
      if (quoteUrl) filtered[0].quoteUrl = quoteUrl;
    }

    return filtered;
  }

  /**
   * The X share page the compose is on. The earlier X web client stays on /intent/post or /intent/tweet with the
   * share link's `via` account in the address: { via, text: null }. The new X web client opens /compose/post with
   * the whole text it filled in, "via @name" included, as `text`: { via: null, text }. Null on any other page, and on
   * a share page without them.
   * @returns {{ via: string|null, text: string|null }|null}
   */
  function extractShare() {
    const page = SHARE_PAGE_RE.exec(location.pathname);
    if (!page) return null;
    const params = new URLSearchParams(location.search);
    if (page[1].startsWith("intent/")) {
      const via = params.get("via");
      return via ? { via, text: null } : null;
    }
    const text = params.get("text");
    return text ? { via: null, text } : null;
  }

  // ─── Message Helpers ─────────────────────────────────────

  /**
   * Wake the service worker with a lightweight ping, then send the real message,
   * once: when the ping is answered, or after one second without an answer.
   * Avoids retrying non-idempotent messages (e.g. POST_TO_BSKY) which could
   * cause duplicate posts if the first attempt partially succeeds.
   */
  function sendMessageWithWakeup(msg, callback) {
    let sent = false;
    let timer;
    function send() {
      if (sent) return;
      sent = true;
      clearTimeout(timer);
      if (!chrome.runtime?.id) {
        callback(undefined, { message: "Extension context invalidated" });
        return;
      }
      chrome.runtime.sendMessage(msg, (res) => {
        callback(res, chrome.runtime.lastError);
      });
    }
    chrome.runtime.sendMessage({ type: "GET_STATUS" }, () => {
      void chrome.runtime.lastError;
      send();
    });
    timer = setTimeout(send, 1000);
  }

  // ─── Post Button Handler ────────────────────────────────

  function handlePostClick(event) {
    if (!enabled || !configured) return;

    // A click on a disabled post button is ignored
    const target = event.target.closest(selectors.postButton);
    if (!target || target.matches(':disabled, [aria-disabled="true"]')) return;
    const root = composeRoot(target);

    // Guard: extension context may be invalidated after extension reload
    if (!chrome.runtime?.id) {
      showToast(translate(i18n, "reloadPage"), true);
      return;
    }

    // Skip edits of existing posts: Bluesky has no edit, and a new post would repeat the one already sent
    if (isEditContext()) return;

    // Skip scheduled posts: X sends them later, and Bluesky would get them now
    if (isScheduledContext(root)) return;

    // Skip replies to existing posts unless the user opted in
    if (!postReplies && isReplyContext(root, target)) return;

    const thread = extractComposeThread(root, composeEditors(root));
    if (thread.length === 0) {
      showToast(translate(i18n, "noText"), true);
      return;
    }

    try {
      sendMessageWithWakeup({ type: "POST_TO_BSKY", thread }, (res, err) => {
        if (err) {
          showToast(translate(i18n, "extensionError"), true);
          return;
        }
        if (res && res.ok) {
          const msg =
            res.postCount > 1
              ? translate(i18n, "postedThread").replace("{count}", String(res.postCount))
              : translate(i18n, "posted");
          showToast(msg);
        } else {
          const reason = errorText(res) || translate(i18n, "unknownError");
          showToast(`Bluesky: ${reason}`, true);
        }
      });
    } catch {
      showToast(translate(i18n, "reloadPage"), true);
    }
  }

  // Capture phase — runs before X's own handler
  document.addEventListener("click", handlePostClick, true);

  // ─── Badge Injection ────────────────────────────────────

  /**
   * Add the badge to `button`, unless it has one, and the class that content.css keeps the badge visible with, which
   * is put back where X has replaced the button's classes.
   */
  function injectBadge(button) {
    if (!button.classList.contains("xtobsky-post-button")) button.classList.add("xtobsky-post-button");
    if (button.querySelector(".xtobsky-badge")) return;

    const badge = document.createElement("span");
    badge.className = "xtobsky-badge";
    badge.appendChild(createIcon("butterfly"));
    badge.title = translate(i18n, "badgeTitle");

    button.appendChild(badge);
  }

  function removeBadges() {
    document.querySelectorAll(".xtobsky-badge").forEach((badge) => badge.remove());
    document.querySelectorAll(".xtobsky-post-button").forEach((button) => button.classList.remove("xtobsky-post-button"));
  }

  /**
   * Show the badge on every post button while crossposting is on and the credentials are set,
   * and remove all badges otherwise. A button the selectors no longer match loses its badge and its class.
   * Each badge is filled with the page's background color, read on every call, so the fill follows a theme
   * change at the next DOM change.
   */
  function syncBadges() {
    if (!enabled || !configured) {
      removeBadges();
      return;
    }
    const buttons = new Set(document.querySelectorAll(selectors.postButton));
    document.querySelectorAll(".xtobsky-badge").forEach((badge) => {
      if (!buttons.has(badge.parentElement)) badge.remove();
    });
    document.querySelectorAll(".xtobsky-post-button").forEach((button) => {
      if (!buttons.has(button)) button.classList.remove("xtobsky-post-button");
    });
    buttons.forEach(injectBadge);
    const ground = getComputedStyle(document.body).backgroundColor;
    document.querySelectorAll(".xtobsky-badge").forEach((badge) => {
      if (badge.style.getPropertyValue("--xtobsky-ground") !== ground) {
        badge.style.setProperty("--xtobsky-ground", ground);
      }
    });
  }

  // Debounced MutationObserver — x.com mutates the DOM heavily,
  // so we coalesce via requestAnimationFrame to avoid thrashing.
  let badgeRafPending = false;

  const observer = new MutationObserver(() => {
    if (!enabled || !configured || badgeRafPending) return;
    badgeRafPending = true;
    requestAnimationFrame(() => {
      badgeRafPending = false;
      syncBadges();
    });
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "id", "data-testid", "data-slot", "aria-multiline", "aria-autocomplete"],
  });
})();
