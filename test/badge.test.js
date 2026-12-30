import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// content.js and content.css run in headless Chrome, driven over the DevTools protocol, on a stand-in
// for X's compose toolbar with the extension APIs stubbed (see stub()).
// Chrome is taken from CHROME_PATH or the platform's usual install path; without one, the cases are
// skipped under a name that says so.
//
// - The badge on a stand-in post button: it is filled with the page's background color and follows it, and it
//   follows each setting's changes in the storage area the setting is kept in, including changes that arrive while
//   the first read is out and the removal of a copy left in local.
// - The post content.js sends, on pages served at https://x.com through the DevTools Fetch domain: the share page,
//   the lines of the DraftJS fallback, and the quoted post's URL, from a quoted post's link and from the history entry
//   of the earlier client's quote composer, whose quoted post has no link.
// - On the same pages, with composes of the new client made from a sanitized native form
//   (test/fixtures/native-compose.html) and composes of the earlier client: post button selection, live textarea
//   values, form and image isolation, avatar exclusion, small attachments shown from a blob: URL, disabled controls,
//   reply settings, the reply modal's in_reply_to address, the new client's thread forms, edit dialog and scheduled
//   posts, the earlier client's scheduled posts, custom selectors, saved legacy defaults, badge clipping and class
//   restoration, and the removal of badges from buttons that no longer match.

const CHROME_PATHS = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
  win32: [
    path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
  ],
};
const chromePath = [process.env.CHROME_PATH, ...(CHROME_PATHS[process.platform] || [])].find((p) => p && fs.existsSync(p));

/**
 * The extension APIs the page runs with: chrome.storage over `areas` ({ local, sync }) with onChanged.
 * window.__fireStorageChange(changes, areaName) applies a change to its area and hands it to the
 * listeners. With `holdLocal` naming a key, the first chrome.storage.local read that asks for it answers
 * what the area held when it was made, once window.__releaseLocal() is called; window.__localHeld turns
 * true when that read is made.
 */
const stub = (areas, holdLocal = "") => `window.chrome = {
  runtime: { id: "test", lastError: undefined, sendMessage(msg, cb) { setTimeout(() => cb({}), 0); } },
  storage: (() => {
    const areas = ${JSON.stringify(areas)};
    const listeners = [];
    let release;
    let hold = ${JSON.stringify(holdLocal)};
    const gate = new Promise((resolve) => { release = resolve; });
    window.__localHeld = false;
    window.__releaseLocal = () => release();
    const area = (name) => ({
      get(keys, cb) {
        const out = {};
        for (const key of [].concat(keys)) if (key in areas[name]) out[key] = JSON.parse(JSON.stringify(areas[name][key]));
        const held = name === "local" && hold && [].concat(keys).includes(hold);
        if (held) { hold = ""; window.__localHeld = true; }
        const answer = held ? gate.then(() => out) : Promise.resolve(out);
        if (cb) return void answer.then(cb);
        return answer;
      },
    });
    window.__fireStorageChange = (changes, areaName) => {
      for (const [key, change] of Object.entries(changes)) {
        if ("newValue" in change) areas[areaName][key] = change.newValue;
        else delete areas[areaName][key];
      }
      listeners.forEach((listener) => listener(changes, areaName));
    };
    return { local: area("local"), sync: area("sync"), onChanged: { addListener: (listener) => listeners.push(listener) } };
  })(),
};`;

// Records every readSettings call content.js makes; window.__settle() waits for all of them, and for the
// ones made while it waits.
const READS = `<script>(() => {
  const read = window.readSettings;
  window.__reads = [];
  window.readSettings = (keys) => { const answer = read(keys); window.__reads.push(answer); return answer; };
  window.__settle = async () => {
    for (let seen = -1; seen !== window.__reads.length;) {
      seen = window.__reads.length;
      await Promise.all(window.__reads);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
})();</script>`;

/** Write the stand-in page into `dir`, with `stubSource` for the extension APIs and `extra` in its body; returns its URL. */
const page = (dir, stubSource, extra = "") => {
  const url = (file) => pathToFileURL(path.resolve(file)).href;
  fs.writeFileSync(path.join(dir, "stub.js"), stubSource);
  fs.writeFileSync(path.join(dir, "page.html"), `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${url("content.css")}"></head>
<body style="background: #ffffff; padding: 40px">
<div data-testid="tweetTextarea_0"></div>
<button data-testid="tweetButtonInline" type="button">Post</button>${extra}
<script src="stub.js"></script><script src="${url("shared.js")}"></script><script src="${url("settings.js")}"></script>${READS}<script src="${url("content.js")}"></script>
</body></html>`);
  return pathToFileURL(path.join(dir, "page.html")).href;
};

const HAS_BADGE = `!!document.querySelector(".xtobsky-badge")`;

/** Start headless Chrome on a DevTools pipe; returns `send(method, params, sessionId)`, `on(method, handler)` and `close()`. */
function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "xtobsky-chrome-"));
  const proc = spawn(chromePath, ["--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
    "--allow-file-access-from-files", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let stderr = "";
  proc.stdio[2].on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  let nextId = 0;
  let buf = "";
  const pending = new Map();
  const handlers = new Map();
  proc.stdio[4].on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.method) handlers.get(msg.method)?.(msg.params, msg.sessionId);
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${JSON.stringify(msg.error)}`));
      else waiter.resolve(msg.result);
    }
  });
  exited.then((code) => {
    for (const waiter of pending.values()) waiter.reject(new Error(`Chrome exited (${code}) before answering ${waiter.method}: ${stderr.slice(-2000)}`));
    pending.clear();
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    proc.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
  });
  const close = async () => {
    if (proc.exitCode === null) await send("Browser.close").catch(() => {});
    const timer = new Promise((resolve) => setTimeout(resolve, 5000, "timeout"));
    if ((await Promise.race([exited, timer])) === "timeout") {
      proc.kill("SIGKILL");
      await exited;
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  /** Call `handler(params, sessionId)` on each DevTools event named `method`. */
  const on = (method, handler) => handlers.set(method, handler);
  return { send, close, on };
}

describe.skipIf(!chromePath)(chromePath ? "post button badge (headless Chrome)" : "post button badge (skipped: no Chrome at CHROME_PATH or the usual install path)", () => {
  let chrome;
  let sessionId;
  let dir;

  /** Evaluate `expression` in the page until `done(value)` holds or `ms` pass; returns the last value. */
  async function until(expression, done, ms = 5000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const { result } = await chrome.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
      if (done(result.value) || Date.now() > deadline) return result.value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  const BADGE_FILL = `(() => { const b = document.querySelector('[data-testid="tweetButtonInline"] .xtobsky-badge'); return b ? getComputedStyle(b).backgroundColor : null; })()`;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "xtobsky-page-"));
    chrome = launch();
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true }));
    await chrome.send("Page.navigate", { url: page(dir, stub({ local: { bskyHandle: "alice.bsky.social" }, sync: {} })) }, sessionId);
  }, 30000);

  afterAll(async () => {
    await chrome?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }, 30000);

  it("fills the badge with the page's background color", async () => {
    expect(await until(BADGE_FILL, (fill) => fill === "rgb(255, 255, 255)")).toBe("rgb(255, 255, 255)");
  }, 30000);

  it("refills the badge once the background changes and the DOM changes", async () => {
    await chrome.send("Runtime.evaluate", { expression: `document.body.style.background = "#000000"; document.body.appendChild(document.createElement("div"));` }, sessionId);
    expect(await until(BADGE_FILL, (fill) => fill === "rgb(0, 0, 0)")).toBe("rgb(0, 0, 0)");
  }, 30000);

  /**
   * Hand content.js `events` ([changes, areaName] pairs) one after the other, each once the reads the one
   * before led to have settled; whether a badge is shown after each.
   */
  async function fire(...events) {
    const { result } = await chrome.send("Runtime.evaluate", {
      expression: `(async () => {
        const shown = [];
        for (const [changes, areaName] of ${JSON.stringify(events)}) {
          __fireStorageChange(changes, areaName);
          await __settle();
          shown.push(${HAS_BADGE});
        }
        return shown;
      })()`,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId);
    return result.value;
  }

  it("takes no change of the handle in sync, where it is not kept", async () => {
    expect(await until(HAS_BADGE, Boolean)).toBe(true);
    expect(await fire([{ bskyHandle: { oldValue: "alice.bsky.social" } }, "sync"])).toEqual([true]);
  }, 30000);

  it("takes crossposting turned off in sync, and not the move to sync removing its local copy", async () => {
    expect(await fire(
      [{ bskyHandle: { newValue: "alice.bsky.social" } }, "local"],
      [{ crosspostEnabled: { newValue: false } }, "sync"],
      [{ crosspostEnabled: { oldValue: false } }, "local"],
    )).toEqual([true, false, false]);
  }, 30000);

  it("takes the handle removed from local", async () => {
    expect(await fire(
      [{ crosspostEnabled: { oldValue: false, newValue: true } }, "sync"],
      [{ bskyHandle: { oldValue: "alice.bsky.social" } }, "local"],
    )).toEqual([true, false]);
  }, 30000);
});

describe.skipIf(!chromePath)(chromePath ? "content.js reading the settings (headless Chrome)" : "content.js reading the settings (skipped: no Chrome at CHROME_PATH or the usual install path)", () => {
  let chrome;
  let sessionId;
  const dirs = [];

  /** Evaluate `expression` in the page, awaiting a promise it gives. */
  async function evaluate(expression) {
    const { result } = await chrome.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    return result.value;
  }

  /** Open a fresh stand-in page over `areas`, and wait until content.js has asked for its settings. */
  async function load(areas, { holdLocal = "", extra = "" } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xtobsky-page-"));
    dirs.push(dir);
    await chrome.send("Page.navigate", { url: page(dir, stub(areas, holdLocal), extra) }, sessionId);
    const deadline = Date.now() + 5000;
    while (!(await evaluate(`document.readyState === "complete" && window.__reads?.length > 0`))) {
      if (Date.now() > deadline) throw new Error("content.js did not read its settings");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  const BADGES = `[!!document.querySelector("#custom-post .xtobsky-badge"), !!document.querySelector('[data-testid="tweetButtonInline"] .xtobsky-badge')]`;

  beforeAll(async () => {
    chrome = launch();
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true }));
  }, 30000);

  afterAll(async () => {
    await chrome?.close();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }, 30000);

  it("takes what its first read gives", async () => {
    await load({ local: { bskyHandle: "alice.bsky.social" }, sync: { crosspostEnabled: true } }, { holdLocal: "bskyHandle" });
    expect(await evaluate(`(async () => { __releaseLocal(); await __settle(); return ${HAS_BADGE}; })()`)).toBe(true);
  }, 30000);

  it("keeps a change that arrives while its first read is out", async () => {
    await load({ local: { bskyHandle: "alice.bsky.social" }, sync: { crosspostEnabled: true } }, { holdLocal: "bskyHandle" });
    expect(await evaluate(`(async () => {
      __fireStorageChange({ crosspostEnabled: { oldValue: true, newValue: false } }, "sync");
      __releaseLocal();
      await __settle();
      return ${HAS_BADGE};
    })()`)).toBe(false);
  }, 30000);

  it("takes the default selectors once a copy left in local is removed", async () => {
    await load(
      { local: { bskyHandle: "alice.bsky.social", customSelectors: { postButton: "#custom-post" } }, sync: {} },
      { extra: `<button id="custom-post" type="button">Custom</button>` },
    );
    expect(await evaluate(`(async () => { await __settle(); return ${BADGES}; })()`)).toEqual([true, false]);
    expect(await evaluate(`(async () => {
      __fireStorageChange({ customSelectors: { oldValue: { postButton: "#custom-post" } } }, "local");
      await __settle();
      return ${BADGES};
    })()`)).toEqual([false, true]);
  }, 30000);

  it("does not bring back a copy in local removed while its first read is out", async () => {
    // The first read has read the copy from local, and answers after the copy is removed and read again.
    // Until it answers there is no handle, so no badge.
    await load(
      { local: { bskyHandle: "alice.bsky.social", customSelectors: { postButton: "#custom-post" } }, sync: {} },
      { holdLocal: "customSelectors", extra: `<button id="custom-post" type="button">Custom</button>` },
    );
    expect(await evaluate(`(async () => {
      while (!__localHeld) await new Promise((resolve) => setTimeout(resolve, 0));
      __fireStorageChange({ customSelectors: { oldValue: { postButton: "#custom-post" } } }, "local");
      await __reads.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const afterReset = ${BADGES};
      __releaseLocal();
      await __settle();
      return [afterReset, ${BADGES}];
    })()`)).toEqual([[false, false], [false, true]]);
  }, 30000);
});

describe.skipIf(!chromePath)(chromePath ? "content.js sending a post (headless Chrome)" : "content.js sending a post (skipped: no Chrome at CHROME_PATH or the usual install path)", () => {
  // The pages are served at https://x.com addresses through the DevTools Fetch domain; nothing leaves the machine.
  let chrome;
  let sessionId;
  let served = { html: "", stub: "" };
  const FILES = { "/__ext/shared.js": "shared.js", "/__ext/settings.js": "settings.js", "/__ext/content.js": "content.js", "/__ext/content.css": "content.css" };
  const LINE = `<div data-block="true"><span data-text="true">Title </span><span data-text="true">https://youtu.be/abc</span><span data-text="true"> via </span><span data-text="true">@YouTube</span></div>`;
  const TEXTAREA = `<div data-testid="tweetTextarea_0">${LINE}</div>`;

  /** Evaluate `expression` in the page, awaiting a promise it gives. */
  async function evaluate(expression) {
    const { result } = await chrome.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    return result.value;
  }

  /**
   * Open `https://x.com${address}` with `compose` in its body and `sync` settings,
   * optionally adding the legacy post button and, when given, setting `historyState` as the history entry's state
   * (X opens its composers with one), and wait for content.js to take its settings.
   */
  async function openCompose(address, compose, sync = {}, legacyButton = true, historyState) {
    served = {
      stub: `${stub({ local: { bskyHandle: "alice.bsky.social" }, sync: { crosspostEnabled: true, ...sync } })}
window.__sent = [];
{ const send = chrome.runtime.sendMessage; chrome.runtime.sendMessage = (msg, cb) => { window.__sent.push(msg); send(msg, cb); }; }`,
      html: `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/__ext/content.css"></head><body>${compose}
${legacyButton ? '<button data-testid="tweetButtonInline" type="button">Post</button>' : ''}
${historyState === undefined ? "" : `<script>history.replaceState(${JSON.stringify(historyState)}, "");</script>`}
<script src="/__ext/stub.js"></script><script src="/__ext/shared.js"></script><script src="/__ext/settings.js"></script>${READS}<script src="/__ext/content.js"></script>
</body></html>`,
    };
    await chrome.send("Page.navigate", { url: `https://x.com${address}` }, sessionId);
    const deadline = Date.now() + 5000;
    while (!(await evaluate(`document.readyState === "complete" && window.__reads?.length > 0`))) {
      if (Date.now() > deadline) throw new Error("content.js did not read its settings");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await evaluate('__settle()');
  }

  /** Read the message sent by a click on the first post button, with `historyState` as in openCompose(). */
  async function sent(address, compose, sync = {}, historyState) {
    await openCompose(address, compose, sync, true, historyState);
    return evaluate(`(async () => {
      document.querySelector('[data-testid="tweetButton"], [data-testid="tweetButtonInline"]').click();
      for (let i = 0; i < 100; i++) {
        const msg = __sent.find((m) => m.type === "POST_TO_BSKY");
        if (msg) return msg;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return null;
    })()`);
  }

  beforeAll(async () => {
    chrome = launch();
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true }));
    chrome.on("Fetch.requestPaused", ({ requestId, request }, eventSession) => {
      const url = new URL(request.url);
      let body;
      let type = "text/javascript";
      if (url.origin !== "https://x.com") body = undefined;
      else if (url.pathname === "/__ext/stub.js") body = served.stub;
      else if (FILES[url.pathname]) {
        body = fs.readFileSync(FILES[url.pathname], "utf8");
        if (url.pathname.endsWith('.css')) type = 'text/css';
      }
      else if (!url.pathname.startsWith("/__ext/")) { body = served.html; type = "text/html"; }
      if (body === undefined) {
        chrome.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, eventSession).catch(() => {});
        return;
      }
      chrome.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: `${type}; charset=utf-8` }],
        body: Buffer.from(body, "utf8").toString("base64"),
      }, eventSession).catch(() => {});
    });
    await chrome.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
  }, 30000);

  afterAll(async () => {
    await chrome?.close();
  }, 30000);

  it("sends the via account of the earlier client's share page", async () => {
    const msg = await sent("/intent/post?url=https%3A%2F%2Fyoutu.be%2Fabc&text=Title&via=YouTube", TEXTAREA);
    expect(msg.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [], share: { via: "YouTube", text: null } }]);
  }, 30000);

  it("sends the text of the new client's share page", async () => {
    const msg = await sent("/compose/post?original_referer=https%3A%2F%2Fyoutu.be%2Fabc&text=Title+https%3A%2F%2Fyoutu.be%2Fabc+via+%40YouTube", TEXTAREA);
    expect(msg.thread[0].share).toEqual({ via: null, text: "Title https://youtu.be/abc via @YouTube" });
  }, 30000);

  it("sends no share page from other pages", async () => {
    expect((await sent("/home", TEXTAREA)).thread[0].share).toBeUndefined();
    expect((await sent("/compose/post", TEXTAREA)).thread[0].share).toBeUndefined();
    expect((await sent("/search?q=a&text=b&via=c", TEXTAREA)).thread[0].share).toBeUndefined();
  }, 30000);

  it("sends no text from the earlier client's share page, and no via from the new one's", async () => {
    expect((await sent("/intent/tweet?text=Ảnh+chụp+hôm+qua+%40desk", TEXTAREA)).thread[0].share).toBeUndefined();
    expect((await sent("/intent/post?text=Title&via=YouTube", TEXTAREA)).thread[0].share).toEqual({ via: "YouTube", text: null });
    expect((await sent("/compose/post?text=Title&via=YouTube", TEXTAREA)).thread[0].share).toEqual({ via: null, text: "Title" });
  }, 30000);

  it("sends the share page with the first post only, and not with the next when the first is empty", async () => {
    const page = "/intent/post?url=https%3A%2F%2Fyoutu.be%2Fabc&text=Title&via=YouTube";
    const second = `<div data-testid="tweetTextarea_1"><div data-block="true"><span data-text="true">next</span></div></div>`;
    const both = await sent(page, TEXTAREA + second);
    expect(both.thread.map((p) => p.share)).toEqual([{ via: "YouTube", text: null }, undefined]);
    const firstEmpty = await sent(page, `<div data-testid="tweetTextarea_0"></div>${second}`);
    expect(firstEmpty.thread).toEqual([{ text: "next", images: [] }]);
  }, 30000);

  it("reads a line of the DraftJS fallback whole, and breaks only between lines", async () => {
    const msg = await sent("/home", `<div class="DraftEditor-root">${LINE}<div data-block="true"><span data-text="true">second</span></div></div>`);
    expect(msg.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube\nsecond", images: [] }]);
  }, 30000);

  it("keeps the empty lines of the DraftJS fallback as the textarea does", async () => {
    const empty = `<div data-block="true"><div><br></div></div>`;
    const lines = `<div data-contents="true">${LINE}${empty}${empty}<div data-block="true"><span data-text="true">C</span></div></div>`;
    const fallback = await sent("/home", `<div class="DraftEditor-root">${lines}</div>`);
    const textarea = await sent("/home", `<div data-testid="tweetTextarea_0">${lines}</div>`);
    expect(fallback.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube\n\n\nC", images: [] }]);
    expect(fallback.thread).toEqual(textarea.thread);
  }, 30000);

  it("reads the DraftJS fallback in document order whatever wraps a line, as the textarea does", async () => {
    const line = (text) => (text ? `<div data-block="true"><span data-text="true">${text}</span></div>` : `<div data-block="true"><div><br></div></div>`);
    for (const middle of ["B", ""]) {
      const lines = `<div data-contents="true">${line("A")}<ul>${line(middle)}</ul>${line("C")}</div>`;
      const fallback = await sent("/home", `<div class="DraftEditor-root">${lines}</div>`);
      const textarea = await sent("/home", `<div data-testid="tweetTextarea_0">${lines}</div>`);
      expect(fallback.thread).toEqual([{ text: middle ? "A\nB\nC" : "A\n\nC", images: [] }]);
      expect(fallback.thread).toEqual(textarea.thread);
    }
  }, 30000);

  it("reads the DraftJS fallback the same when the selector picks the lines", async () => {
    const editor = `<div class="DraftEditor-root"><div data-contents="true">${LINE}<div data-block="true"><span data-text="true">second</span></div></div></div>`;
    const leaves = await sent("/home", editor);
    const lines = await sent("/home", editor, { customSelectors: { fallbackEditor: ".DraftEditor-root [data-block]" } });
    expect(lines.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube\nsecond", images: [] }]);
    expect(lines.thread).toEqual(leaves.thread);
  }, 30000);

  it("sends the quoted post's URL apart from the text", async () => {
    const quote = `<div data-testid="quoteTweet"><a role="link" href="https://x.com/someone/status/1">quoted</a></div>`;
    const msg = await sent("/home", TEXTAREA + quote, { includeQuoteUrl: true });
    expect(msg.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [], quoteUrl: "https://x.com/someone/status/1" }]);
    expect((await sent("/home", TEXTAREA + quote)).thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [] }]);
  }, 30000);

  const NATIVE_FORM = fs.readFileSync(new URL("./fixtures/native-compose.html", import.meta.url), "utf8");
  const NATIVE_POST = 'button[data-slot="xds-button"].bg-btn-primary';

  /** Type into one form, click its enabled post button and wait for the recorded request. */
  async function nativePost(index, text) {
    return evaluate(`(async () => {
      const form = document.querySelectorAll('form')[${index}];
      form.querySelector('textarea').value = ${JSON.stringify(text)};
      const button = form.querySelector(${JSON.stringify(NATIVE_POST)});
      button.disabled = false;
      button.querySelector('span').click();
      for (let i = 0; i < 100; i++) {
        const msg = __sent.find((m) => m.type === 'POST_TO_BSKY');
        if (msg) return msg;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return null;
    })()`);
  }

  it("recognizes only the native form's post button and reads the live textarea value", async () => {
    await openCompose('/home', NATIVE_FORM, {}, false);
    expect(await evaluate(`Array.from(document.querySelectorAll('button')).filter(b => b.querySelector('.xtobsky-badge')).map(b => b.textContent.trim())`)).toEqual(['Post']);
    const text = 'First 日本語 #test @example.test\n\nhttps://example.com/ 😀';
    expect((await nativePost(0, text))?.thread).toEqual([{text, images: []}]);
  }, 30000);

  it("takes only the clicked native form, ignoring another draft and a legacy editor", async () => {
    await openCompose('/home', TEXTAREA + NATIVE_FORM + NATIVE_FORM, {}, false);
    await evaluate(`document.querySelector('textarea').value = 'Other private draft'`);
    expect((await nativePost(1, 'Chosen draft'))?.thread).toEqual([{text: 'Chosen draft', images: []}]);
  }, 30000);

  it("does not hook native toolbar controls or a primary button outside a compose form", async () => {
    await openCompose('/home', NATIVE_FORM + '<button data-slot="xds-button" class="bg-btn-primary">Outside</button>', {}, false);
    expect(await evaluate(`(() => {
      const controls = [...document.querySelectorAll('button:not(.bg-btn-primary)'), document.body.lastElementChild].filter(b => b?.tagName === 'BUTTON');
      const outside = document.querySelector('body > button');
      controls.push(outside);
      controls.forEach(b => b.click());
      return {badges:controls.filter(b => b.querySelector('.xtobsky-badge')).length, messages:__sent, toast:document.querySelector('#xtobsky-toast')?.textContent};
    })()`)).toEqual({badges:0, messages:[]});
  }, 30000);

  it("ignores a click on a child of a disabled native post button", async () => {
    await openCompose('/home', NATIVE_FORM, {}, false);
    expect(await evaluate(`(() => {
      document.querySelector('textarea').value = 'Unsubmitted';
      document.querySelector(${JSON.stringify(NATIVE_POST)}).firstElementChild.dispatchEvent(new MouseEvent('click', {bubbles:true}));
      return {messages:__sent, toast:document.querySelector('#xtobsky-toast')?.textContent};
    })()`)).toEqual({messages:[]});
  }, 30000);

  it("excludes the native avatar and reports an empty compose instead of sending it", async () => {
    await openCompose('/home', NATIVE_FORM, {}, false);
    expect(await evaluate(`(async () => {
      const avatar = document.querySelector('.x-avatar img');
      await avatar.decode();
      const button = document.querySelector(${JSON.stringify(NATIVE_POST)});
      button.disabled = false;
      button.click();
      return {width:avatar.naturalWidth, messages:__sent, toast:document.querySelector('#xtobsky-toast')?.textContent};
    })()`)).toMatchObject({width:96, messages:[], toast:expect.stringMatching(/no text found|テキストが見つかりません/)});
  }, 30000);

  it("keeps the native badge outside the button's clip and removes it when disabled in settings", async () => {
    await openCompose('/home', '<style>.overflow-clip{overflow:clip} button{width:64px;height:36px} button.group svg:not([class*="size-"]){width:18px;height:18px}</style>' + NATIVE_FORM, {}, false);
    expect(await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(NATIVE_POST)});
      const badge = button.querySelector('.xtobsky-badge');
      return {overflow:getComputedStyle(button).overflow, width:badge?.getBoundingClientRect().width, icon:badge?.querySelector('svg').getBoundingClientRect().width};
    })()`)).toEqual({overflow:'visible', width:20, icon:13});
    await evaluate(`__fireStorageChange({crosspostEnabled:{newValue:false}},'sync');__settle()`);
    expect(await evaluate(`({badges:document.querySelectorAll('.xtobsky-badge').length, overflow:getComputedStyle(document.querySelector(${JSON.stringify(NATIVE_POST)})).overflow})`)).toEqual({badges:0, overflow:'clip'});
  }, 30000);

  it.each([false, true])("upgrades saved legacy defaults on initial or live settings (live=%s)", async (live) => {
    const customSelectors = {
      postButton: '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]',
      tweetTextarea: '[data-testid="tweetTextarea_${n}"]',
      textSpan: '[data-text="true"]',
      fallbackEditor: '.DraftEditor-root [data-text="true"]',
      quoteTweetLink: '[data-testid="quoteTweet"] a[role="link"][href*="/status/"]',
    };
    await openCompose('/home', NATIVE_FORM, live ? {} : {customSelectors}, false);
    if (live) await evaluate(`__fireStorageChange({customSelectors:{newValue:${JSON.stringify(customSelectors)}}},'sync');__settle()`);
    expect(await evaluate(`document.querySelectorAll('.xtobsky-badge').length`)).toBe(1);
    expect((await nativePost(0, 'Saved defaults'))?.thread).toEqual([{text:'Saved defaults', images:[]}]);
  }, 30000);

  it("restores the badge class after X replaces button classes", async () => {
    await openCompose('/home', '<style>.overflow-clip{overflow:clip}</style>' + NATIVE_FORM, {}, false);
    await evaluate(`(async () => {
      document.querySelector(${JSON.stringify(NATIVE_POST)}).classList.remove('xtobsky-post-button');
      document.body.appendChild(document.createElement('div'));
      await __settle();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    })()`);
    expect(await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(NATIVE_POST)});
      return {cls:button.classList.contains('xtobsky-post-button'), overflow:getComputedStyle(button).overflow, position:getComputedStyle(button).position};
    })()`)).toEqual({cls:true, overflow:'visible', position:'relative'});
    await evaluate(`__fireStorageChange({crosspostEnabled:{newValue:false}},'sync');__settle()`);
    expect(await evaluate(`document.querySelectorAll('.xtobsky-badge, .xtobsky-post-button').length`)).toBe(0);
  }, 30000);

  it("removes and restores badges as native buttons and editors stop matching", async () => {
    await openCompose('/home', NATIVE_FORM, {}, false);
    const snapshots = await evaluate(`(async () => {
      const button = document.querySelector(${JSON.stringify(NATIVE_POST)});
      const editor = document.querySelector('textarea');
      const parent = editor.parentElement;
      const samples = [];
      const sample = async () => {
        await __settle();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        samples.push([!!button.querySelector('.xtobsky-badge'), button.classList.contains('xtobsky-post-button')]);
      };
      await sample();
      editor.remove(); await sample(); parent.appendChild(editor); await sample();
      button.classList.remove('bg-btn-primary'); await sample(); button.classList.add('bg-btn-primary'); await sample();
      editor.removeAttribute('aria-autocomplete'); await sample(); editor.setAttribute('aria-autocomplete','list'); await sample();
      return samples;
    })()`);
    expect(snapshots).toEqual([[true,true],[false,false],[true,true],[false,false],[true,true],[false,false],[true,true]]);
  }, 30000);

  it.each(['[data-editor]', '[data-editor="${n}"]'])("isolates custom editors and quotes by clicked form (%s)", async (tweetTextarea) => {
    const form = NATIVE_FORM.replace('aria-autocomplete="list"', 'data-editor="0"');
    const other = form.replace('</form>', '<a href="https://x.com/other/status/1">Private quote</a></form>');
    await openCompose('/home', other + form, {includeQuoteUrl:true, customSelectors:{postButton:NATIVE_POST,tweetTextarea}}, false);
    await evaluate(`document.querySelector('textarea').value = 'Private draft'`);
    expect((await nativePost(1, 'Selected draft'))?.thread).toEqual([{text:'Selected draft', images:[]}]);
  }, 30000);

  it.each([true, false])("isolates reply context from other forms in one dialog (reply=%s)", async (reply) => {
    const quote = '<div data-testid="quoteTweet"><a role="link" href="https://x.com/other/status/1">Quote</a></div>';
    const source = '<div data-testid="tweet">Reply source</div>';
    const form = NATIVE_FORM.replace('aria-autocomplete="list"', 'data-editor');
    const other = form.replace('</form>', (reply ? quote : source) + '</form>');
    const chosen = form.replace('</form>', (reply ? source : '') + '</form>');
    await openCompose('/home', '<div role="dialog">' + other + chosen + '</div>', {customSelectors:{postButton:NATIVE_POST,tweetTextarea:'[data-editor]'}}, false);
    const messages = await evaluate(`(async () => {
      const form = document.querySelectorAll('form')[1];
      form.querySelector('textarea').value = 'Chosen';
      const button = form.querySelector(${JSON.stringify(NATIVE_POST)});
      button.disabled = false;
      button.click();
      await __settle();
      return __sent.filter(m => m.type === 'POST_TO_BSKY');
    })()`);
    expect(messages.map(m => m.thread)).toEqual(reply ? [] : [[{text:'Chosen',images:[]}]]);
  }, 30000);

  it("honors custom post selectors and restores native defaults when reset", async () => {
    await openCompose('/home', NATIVE_FORM, {customSelectors:{postButton:'#absent'}}, false);
    expect(await evaluate(`document.querySelectorAll('.xtobsky-badge').length`)).toBe(0);
    await evaluate(`__fireStorageChange({customSelectors:{}},'sync');__settle()`);
    expect(await evaluate(`document.querySelectorAll('.xtobsky-badge').length`)).toBe(1);
  }, 30000);

  it("reads native custom textarea selectors without repeating the same editor", async () => {
    await openCompose('/home', NATIVE_FORM, {customSelectors:{tweetTextarea:'textarea'}}, false);
    expect((await nativePost(0, 'Custom editor'))?.thread).toEqual([{text:'Custom editor', images:[]}]);
  }, 30000);

  it.each([false, true])("keeps editor images in their own row within a multi-editor form (custom=%s)", async (custom) => {
    const form = custom ? NATIVE_FORM.replace('aria-autocomplete="list"', 'data-editor') : NATIVE_FORM;
    const settings = custom ? {customSelectors:{postButton:NATIVE_POST,tweetTextarea:'[data-editor]'}} : {};
    await openCompose('/home', form, settings, false);
    const result = await evaluate(`(async () => {
      const form = document.querySelector('form');
      const first = form.firstElementChild;
      const second = first.cloneNode(true);
      form.insertBefore(second, first.nextSibling);
      const image = (color) => {
        const img = document.createElement('img');
        img.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="' + color + '"/></svg>');
        return img;
      };
      const red = image('red');
      const blue = image('blue');
      first.appendChild(red);
      second.appendChild(blue);
      await Promise.all([red.decode(), blue.decode(), ...Array.from(form.querySelectorAll('.x-avatar img')).map(img => img.decode())]);
      first.querySelector('textarea').value = 'First';
      second.querySelector('textarea').value = 'Second';
      const button = form.querySelector(${JSON.stringify(NATIVE_POST)});
      button.disabled = false;
      button.click();
      for (let i = 0; i < 100; i++) {
        const msg = __sent.find(m => m.type === 'POST_TO_BSKY');
        if (msg) return msg;
        await new Promise(r => setTimeout(r, 20));
      }
      return null;
    })()`);
    expect(result.thread.map(p => ({text:p.text, images:p.images.length}))).toEqual([{text:'First',images:1},{text:'Second',images:1}]);
    expect(result.thread[0].images[0].base64).not.toBe(result.thread[1].images[0].base64);
  }, 30000);

  it("recognizes the native post button independently of its language and carries share metadata", async () => {
    await openCompose('/compose/post?text=Shared+link', NATIVE_FORM.replace('>Post<', '>ポストする<'), {}, false);
    expect((await nativePost(0, 'Shared link'))?.thread).toEqual([{text:'Shared link',images:[],share:{via:null,text:'Shared link'}}]);
  }, 30000);

  it.each([
    '[data-testid="tweetTextarea_${n}"], textarea',
    'textarea, [data-testid="tweetTextarea_${n}"]',
  ])("reads each editor once with mixed indexed and unindexed selectors (%s)", async (tweetTextarea) => {
    const form = NATIVE_FORM.replace('</textarea>', 'First</textarea><textarea>Second</textarea>');
    await openCompose('/home', form, {customSelectors:{tweetTextarea}}, false);
    // Bound selector queries so a regression fails without hanging the Chrome process.
    await evaluate(`(() => {
      const query = Element.prototype.querySelectorAll;
      let queries = 0;
      Element.prototype.querySelectorAll = function(selector) {
        if (selector.includes('tweetTextarea_') && ++queries > 50) throw new Error('Repeated editor query');
        return query.call(this, selector);
      };
    })()`);
    expect((await nativePost(0, 'First'))?.thread).toEqual([{text:'First',images:[]},{text:'Second',images:[]}]);
  }, 30000);

  it.each([false, true])("keeps mixed selector order and overlapping numbered editors (overlap=%s)", async (overlap) => {
    const row = (text, n, plain) => '<section><textarea' + (n === null ? '' : ' data-testid="tweetTextarea_' + n + '"') + (plain ? ' class="plain"' : '') + '>' + text + '</textarea></section>';
    const markup = '<form>' + row('First',0,false) + row('Second',1,overlap) + row('Third',overlap ? 2 : null,!overlap) + '<button data-testid="tweetButton" type="button">Post</button></form>';
    await openCompose('/home', markup, {customSelectors:{tweetTextarea:'[data-testid="tweetTextarea_${n}"], .plain'}}, false);
    const messages = await evaluate(`(async () => {
      document.querySelector('[data-testid="tweetButton"]').click();
      await __settle();
      return __sent.filter(m => m.type === 'POST_TO_BSKY');
    })()`);
    expect(messages.map(m => m.thread.map(p => p.text))).toEqual([['First','Second','Third']]);
  }, 30000);

  it.each([0, 1])("isolates legacy inline and dialog drafts, images and quotes (button=%s)", async (index) => {
    const image = (color) => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="' + color + '"/></svg>');
    const row = (text,color) => '<section><textarea data-testid="tweetTextarea_0">' + text + '</textarea><img alt="' + text + '" src="' + image(color) + '"></section><button data-testid="tweetButton" type="button">Post</button>';
    const quote = '<div data-testid="quoteTweet"><a role="link" href="https://x.com/other/status/1">Quote</a></div>';
    await openCompose('/home', '<main>' + row('Inline','red') + '<div role="dialog">' + row('Dialog','blue') + quote + '</div></main>', {includeQuoteUrl:true}, false);
    const thread = await evaluate(`(async () => {
      await Promise.all([...document.querySelectorAll('img')].map(img => img.decode()));
      document.querySelectorAll('[data-testid="tweetButton"]')[${index}].click();
      await __settle();
      return __sent.find(m => m.type === 'POST_TO_BSKY')?.thread;
    })()`);
    expect(thread?.length).toBe(1);
    expect(thread[0].text).toBe(index ? 'Dialog' : 'Inline');
    expect(thread[0].images.map(img => img.alt)).toEqual([index ? 'Dialog' : 'Inline']);
    expect(thread[0].quoteUrl).toBe(index ? 'https://x.com/other/status/1' : undefined);
  }, 30000);

  it.each(['form', 'section', 'div role="dialog"'])("keeps own attachments beside a nested dialog (%s)", async (owner) => {
    const image = (alt) => '<img alt="' + alt + '" src="data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>') + '">';
    const picker = '<div role="dialog">' + image('Other') + '<a href="https://x.com/other/status/2">Other quote</a></div>';
    const markup = '<' + owner + '><div><textarea data-testid="tweetTextarea_0">Own</textarea></div>' + picker + image('Own') + '<a href="https://x.com/own/status/1">Own quote</a><button type="button" data-testid="tweetButton">Post</button></' + owner.split(' ')[0] + '>';
    await openCompose('/home', markup, {includeQuoteUrl:true}, false);
    const thread = await evaluate(`(async () => {
      await Promise.all([...document.images].map(img => img.decode()));
      document.querySelector('[data-testid="tweetButton"]').click();
      await __settle();
      return __sent.find(m => m.type === 'POST_TO_BSKY')?.thread;
    })()`);
    expect(thread?.length).toBe(1);
    expect(thread[0]).toMatchObject({text:'Own',quoteUrl:'https://x.com/own/status/1'});
    expect(thread[0].images.map(img => img.alt)).toEqual(['Own']);
  }, 30000);

  it("sends a small attachment shown from a blob: URL, and still skips a small image that is not", async () => {
    // X shows a file the user attaches from a blob: URL; a 333x72 screenshot was dropped as an icon before
    const markup = '<section><textarea data-testid="tweetTextarea_0">Small</textarea><div data-testid="attachments"></div></section><button data-testid="tweetButton" type="button">Post</button>';
    await openCompose('/home', markup, {}, false);
    const images = await evaluate(`(async () => {
      const add = async (alt, src) => {
        const img = document.createElement('img');
        img.alt = alt;
        img.src = src;
        document.querySelector('[data-testid="attachments"]').append(img);
        await img.decode();
      };
      const canvas = document.createElement('canvas');
      canvas.width = 333;
      canvas.height = 72;
      canvas.getContext('2d').fillRect(0, 0, 333, 72);
      const file = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const svg = (w, h) => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><rect width="' + w + '" height="' + h + '"/></svg>');
      await add('Attached', URL.createObjectURL(file));
      await add('Icon', svg(72, 72));
      await add('Banner', svg(333, 72));
      document.querySelector('[data-testid="tweetButton"]').click();
      await __settle();
      return __sent.find(m => m.type === 'POST_TO_BSKY')?.thread.map(p => p.images.map(img => [img.alt, img.width, img.height]));
    })()`);
    expect(images).toEqual([[['Attached', 333, 72]]]);
  }, 30000);

  it.each([0, 1])("isolates legacy dialog replies from the inline draft (button=%s)", async (index) => {
    const row = (text) => '<textarea data-testid="tweetTextarea_0">' + text + '</textarea><button data-testid="tweetButton" type="button">Post</button>';
    await openCompose('/home', row('Inline') + '<div role="dialog"><div data-testid="tweet">Source</div>' + row('Reply') + '</div>', {}, false);
    const messages = await evaluate(`(async () => {
      document.querySelectorAll('[data-testid="tweetButton"]')[${index}].click();
      await __settle();
      return __sent.filter(m => m.type === 'POST_TO_BSKY');
    })()`);
    expect(messages.map(m => m.thread)).toEqual(index ? [] : [[{text:'Inline',images:[]}]]);
  }, 30000);

  it.each([
    {path:'/home', source:'<div data-testid="tweet">Source</div>', postReplies:false, sends:false},
    {path:'/home', source:'<div data-testid="tweet">Source</div>', postReplies:true, sends:true},
    {path:'/someone/status/1', source:'', postReplies:false, sends:true},
    {path:'/home', source:'<div data-testid="quoteTweet"><a role="link" href="https://x.com/other/status/1">Quote</a></div>', postReplies:false, sends:true},
  ])("uses fallback editors for modal reply detection (%j)", async ({path,source,postReplies,sends}) => {
    const editor = '<div class="DraftEditor-root"><div data-block><span data-text="true">Fallback</span></div></div>';
    const markup = '<div role="dialog">' + source + '<form>' + editor + '<button type="button" data-testid="tweetButton">Post</button></form></div>';
    await openCompose(path, markup, {postReplies}, false);
    const messages = await evaluate(`(async () => {
      document.querySelector('[data-testid="tweetButton"]').click();
      await __settle();
      return __sent.filter(m => m.type === 'POST_TO_BSKY');
    })()`);
    expect(messages.map(m => m.thread)).toEqual(sends ? [[{text:'Fallback',images:[]}]] : []);
  }, 30000);

  it("keeps native inline replies opt-in on a status page", async () => {
    await openCompose('/someone/status/1', NATIVE_FORM, {}, false);
    expect(await evaluate(`(() => {
      document.querySelector('textarea').value = 'Reply';
      const button = document.querySelector(${JSON.stringify(NATIVE_POST)});
      button.disabled = false;
      button.click();
      return __sent;
    })()`)).toEqual([]);
    await evaluate(`__fireStorageChange({postReplies:{newValue:true}},'sync');__settle()`);
    expect((await nativePost(0, 'Reply'))?.thread).toEqual([{text:'Reply',images:[]}]);
  }, 30000);

  // The reply composer of the new X web client: a modal at
  // /compose/post?in_reply_to=<post id>, which renders no [data-testid="tweet"] for the post replied to. Its compose
  // page takes in_reply_to as a reply only when it is a decimal post id from 1 to 2^63 - 1.
  it.each([
    {address:'/compose/post?in_reply_to=1234567890123456789', dialog:true, postReplies:false, sends:false},
    {address:'/compose/post?in_reply_to=1234567890123456789', dialog:false, postReplies:false, sends:false},
    {address:'/compose/post/?in_reply_to=1', dialog:true, postReplies:false, sends:false},
    {address:'/compose/post?in_reply_to=9223372036854775807', dialog:true, postReplies:false, sends:false},
    {address:'/intent/post?in_reply_to=1&text=Reply', dialog:true, postReplies:false, sends:false},
    {address:'/intent/tweet?in_reply_to=1', dialog:true, postReplies:false, sends:false},
    {address:'/compose/post?in_reply_to=1234567890123456789', dialog:true, postReplies:true, sends:true},
    {address:'/compose/post', dialog:true, postReplies:false, sends:true},
    {address:'/compose/post?quote_tweet_id=1', dialog:true, postReplies:false, sends:true},
    {address:'/compose/post?text=in_reply_to', dialog:true, postReplies:false, sends:true},
    {address:'/home?in_reply_to=1', dialog:true, postReplies:false, sends:true},
    // No post id in in_reply_to: X composes a new post, and the dialog's own markers decide
    {address:'/compose/post?in_reply_to=', dialog:true, postReplies:false, sends:true},
    {address:'/intent/tweet?text=hello&in_reply_to=', dialog:true, postReplies:false, sends:true},
    {address:'/compose/post?in_reply_to', dialog:true, postReplies:false, sends:true},
    {address:'/compose/post?in_reply_to=abc', dialog:true, postReplies:false, sends:true},
    {address:'/compose/post?in_reply_to=0', dialog:true, postReplies:false, sends:true},
    {address:'/compose/post?in_reply_to=9223372036854775808', dialog:true, postReplies:false, sends:true},
    {address:'/intent/tweet?text=hello&in_reply_to=', dialog:true, source:true, postReplies:false, sends:false},
  ])("tells the native reply modal by its address (%j)", async ({address,dialog,source,postReplies,sends}) => {
    const compose = (source ? '<div data-testid="tweet">Source</div>' : '') + NATIVE_FORM;
    await openCompose(address, dialog ? '<div role="dialog">' + compose + '</div>' : compose, {postReplies}, false);
    const messages = await evaluate(`(async () => {
      document.querySelector('textarea').value = 'Reply';
      const button = document.querySelector(${JSON.stringify(NATIVE_POST)});
      button.disabled = false;
      button.click();
      await __settle();
      return __sent.filter(m => m.type === 'POST_TO_BSKY');
    })()`);
    expect(messages.map(m => m.thread.map(p => p.text))).toEqual(sends ? [['Reply']] : []);
  }, 30000);

  // The thread composer of the new X web client: each post is a native compose
  // form of its own in the compose dialog, and only the focused post's form holds the toolbar, with its media picker
  // and the post button ("Post all"); the other posts' forms hold the post body only
  const NATIVE_THREAD_POST = NATIVE_FORM.slice(0, NATIVE_FORM.indexOf('<div class="after:x-scroll-fade-end')) + '</form>';
  const svgImage = (alt) => '<img alt="' + alt + '" src="data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>') + '">';
  const withImage = (form, alt) => form.replace('</form>', svgImage(alt) + '</form>');

  /**
   * Fill the native forms' textareas with `texts`, click the enabled post button at `button` (0: the first), and return
   * the recorded threads, each post as its text, its images' alt and, when it has one, its quoted post's URL.
   */
  async function nativeThread(texts, button = 0) {
    return evaluate(`(async () => {
      await Promise.all([...document.images].map(img => img.decode()));
      const texts = ${JSON.stringify(texts)};
      document.querySelectorAll('form textarea').forEach((textarea, i) => { textarea.value = texts[i]; });
      const button = document.querySelectorAll(${JSON.stringify(NATIVE_POST)})[${button}];
      button.disabled = false;
      button.click();
      await __settle();
      for (let i = 0; i < 50 && !__sent.some(m => m.type === 'POST_TO_BSKY'); i++) await new Promise(r => setTimeout(r, 20));
      return __sent.filter(m => m.type === 'POST_TO_BSKY').map(m => m.thread.map(p => ({text: p.text, images: p.images.map(img => img.alt), ...(p.quoteUrl ? {quoteUrl: p.quoteUrl} : {})})));
    })()`);
  }

  it.each([
    {focused: 'last', forms: [NATIVE_THREAD_POST, NATIVE_THREAD_POST, NATIVE_FORM]},
    {focused: 'first', forms: [NATIVE_FORM, NATIVE_THREAD_POST, NATIVE_THREAD_POST]},
    {focused: 'middle', forms: [NATIVE_THREAD_POST, NATIVE_FORM, NATIVE_THREAD_POST]},
  ])("sends every post of the new client's thread, whichever post holds the button ($focused)", async ({forms}) => {
    await openCompose('/compose/post', '<div role="dialog"><div>' + forms.join('') + '</div></div>', {}, false);
    expect(await nativeThread(['First', 'Second', 'Third'])).toEqual([[
      {text: 'First', images: []}, {text: 'Second', images: []}, {text: 'Third', images: []},
    ]]);
  }, 30000);

  it("keeps each thread post's images in its own form, and takes none from the dialog outside the forms", async () => {
    const forms = withImage(NATIVE_THREAD_POST, 'first image') + withImage(NATIVE_FORM, 'second image');
    await openCompose('/compose/post', '<div role="dialog">' + svgImage('outside image') + '<div>' + forms + '</div></div>', {}, false);
    expect(await nativeThread(['First', 'Second'])).toEqual([[
      {text: 'First', images: ['first image']}, {text: 'Second', images: ['second image']},
    ]]);
  }, 30000);

  it("keeps native forms outside a dialog apart", async () => {
    await openCompose('/home', NATIVE_THREAD_POST + NATIVE_FORM, {}, false);
    expect(await nativeThread(['Other', 'Clicked'])).toEqual([[{text: 'Clicked', images: []}]]);
  }, 30000);

  it.each([0, 1])("keeps native forms that each hold a post button apart in one dialog (button=%s)", async (button) => {
    await openCompose('/compose/post', '<div role="dialog"><div>' + NATIVE_FORM + NATIVE_FORM + '</div></div>', {}, false);
    expect(await nativeThread(['A', 'B'], button)).toEqual([[{text: button ? 'B' : 'A', images: []}]]);
  }, 30000);

  it("keeps native drafts apart when a custom post selector takes enabled buttons only and the other button is disabled", async () => {
    const scheduled = '<button data-slot="xds-button" type="button"><svg data-icon="icon-calendar-schedule"></svg><span>Will send on …</span></button>';
    for (const postButton of [NATIVE_POST + ':enabled', NATIVE_POST + ':not([disabled])']) {
      for (const button of [0, 1]) {
        await openCompose('/compose/post', '<div role="dialog"><div>' + NATIVE_FORM + NATIVE_FORM + '</div></div>', {customSelectors: {postButton}}, false);
        expect(await nativeThread(['A', 'B'], button)).toEqual([[{text: button ? 'B' : 'A', images: []}]]);
      }
      // The other draft's scheduled time does not stop the clicked one
      const other = NATIVE_FORM.replace('</form>', scheduled + '</form>');
      await openCompose('/compose/post', '<div role="dialog"><div>' + other + NATIVE_FORM + '</div></div>', {customSelectors: {postButton}}, false);
      expect(await nativeThread(['A', 'B'], 1)).toEqual([[{text: 'B', images: []}]]);
    }
  }, 30000);

  it("tells a thread by its one toolbar, whatever the post button selectors are", async () => {
    // Drafts that each hold a toolbar stay apart, with a custom class and an enabled-only custom selector too
    const custom = NATIVE_FORM.replace('bg-btn-primary', 'custom-post');
    for (const postButton of ['button.custom-post:enabled', 'button.custom-post:not([disabled])']) {
      for (const button of [0, 1]) {
        await openCompose('/compose/post', '<div role="dialog"><div>' + custom + custom + '</div></div>', {customSelectors: {postButton}}, false);
        expect(await evaluate(`(async () => {
          document.querySelectorAll('form textarea').forEach((textarea, i) => { textarea.value = 'AB'[i]; });
          const button = document.querySelectorAll('button.custom-post')[${button}];
          button.disabled = false;
          button.click();
          await __settle();
          for (let i = 0; i < 50 && !__sent.some(m => m.type === 'POST_TO_BSKY'); i++) await new Promise(r => setTimeout(r, 20));
          return __sent.filter(m => m.type === 'POST_TO_BSKY').map(m => m.thread.map(p => p.text));
        })()`)).toEqual([[button ? 'B' : 'A']]);
      }
    }
    // A thread whose post button only a custom selector finds is still one thread
    await openCompose('/compose/post', '<div role="dialog"><div>' + NATIVE_THREAD_POST + custom + '</div></div>', {customSelectors: {postButton: 'button.custom-post'}}, false);
    expect(await evaluate(`(async () => {
      document.querySelectorAll('form textarea').forEach((textarea, i) => { textarea.value = ['First', 'Second'][i]; });
      const button = document.querySelector('button.custom-post');
      button.disabled = false;
      button.click();
      await __settle();
      for (let i = 0; i < 50 && !__sent.some(m => m.type === 'POST_TO_BSKY'); i++) await new Promise(r => setTimeout(r, 20));
      return __sent.filter(m => m.type === 'POST_TO_BSKY').map(m => m.thread.map(p => p.text));
    })()`)).toEqual([['First', 'Second']]);
  }, 30000);

  it("reads a reply source or a scheduled time only in the clicked form when native forms each hold a post button", async () => {
    const source = '<div data-testid="tweet">Reply source</div>';
    const scheduled = '<button data-slot="xds-button" type="button"><svg data-icon="icon-calendar-schedule"></svg><span>Will send on …</span></button>';
    for (const marker of [source, scheduled]) {
      const other = NATIVE_FORM.replace('</form>', marker + '</form>');
      await openCompose('/compose/post', '<div role="dialog"><div>' + other + NATIVE_FORM + '</div></div>', {}, false);
      expect(await nativeThread(['Other', 'Clicked'], 1)).toEqual([[{text: 'Clicked', images: []}]]);
    }
  }, 30000);

  it("takes the quoted post of a thread from the first post's own form only", async () => {
    const quote = (id) => '<div data-testid="quoteTweet"><a role="link" href="https://x.com/someone/status/' + id + '">quoted</a></div>';
    const thread = async (outside, first, second) => {
      const forms = NATIVE_THREAD_POST.replace('</form>', first + '</form>') + NATIVE_FORM.replace('</form>', second + '</form>');
      await openCompose('/compose/post', '<div role="dialog">' + outside + '<div>' + forms + '</div></div>', {includeQuoteUrl: true}, false);
      return (await nativeThread(['First', 'Second']))[0][0].quoteUrl;
    };
    expect(await thread('', quote(1), '')).toBe('https://x.com/someone/status/1');
    expect(await thread(quote(2), '', '')).toBeUndefined();
    expect(await thread(quote(2), quote(1), '')).toBe('https://x.com/someone/status/1');
    expect(await thread('', '', quote(3))).toBeUndefined();
  }, 30000);

  // The edit dialog of the new X web client: /compose/post with edit_tweet_id,
  // taken as an edit whatever its value, with the same editor, form and button as a new post ("Update")
  it.each([
    {address: '/compose/post?edit_tweet_id=1234567890123456789', postReplies: false, sends: false},
    {address: '/compose/post/?edit_tweet_id=1', postReplies: false, sends: false},
    {address: '/compose/post?edit_tweet_id=', postReplies: false, sends: false},
    {address: '/compose/post?edit_tweet_id=1', postReplies: true, sends: false},
    {address: '/compose/post', postReplies: false, sends: true},
    {address: '/compose/post?draft_tweet_id=1', postReplies: false, sends: true},
    {address: '/home?edit_tweet_id=1', postReplies: false, sends: true},
  ])("sends no edit of an existing post from the new client's edit dialog (%j)", async ({address, postReplies, sends}) => {
    await openCompose(address, '<div role="dialog">' + NATIVE_FORM + '</div>', {postReplies}, false);
    expect(await nativeThread(['Edited'])).toEqual(sends ? [[{text: 'Edited', images: []}]] : []);
  }, 30000);

  // A scheduled post in the new X web client: the compose shows a scheduled-time
  // button without an aria-label that holds the schedule icon, while the toolbar's schedule button holds the same icon
  // with an aria-label; /compose/post?scheduled_tweet_id=… reopens a scheduled post
  const SCHEDULE_ICON = '<svg data-icon="icon-calendar-schedule" aria-hidden="true"></svg>';
  const SCHEDULED_TIME = '<button data-slot="xds-button" type="button">' + SCHEDULE_ICON + '<span>Will send on Sun, Nov 30, 2026 at 9:00 AM</span></button>';
  const SCHEDULE_TOOLBAR = '<button data-slot="xds-button" aria-label="Schedule post" type="button">' + SCHEDULE_ICON + '</button>';
  const withScheduledTime = (form) => form.replace('<textarea', SCHEDULED_TIME + '<textarea');
  const withScheduleToolbar = (form) => form.replace('</form>', SCHEDULE_TOOLBAR + '</form>');

  it.each([
    {name: 'scheduled time in the form', address: '/compose/post', compose: '<div role="dialog">' + withScheduleToolbar(withScheduledTime(NATIVE_FORM)) + '</div>', sends: false},
    {name: 'scheduled time in the thread\'s first post', address: '/compose/post', compose: '<div role="dialog"><div>' + withScheduledTime(NATIVE_THREAD_POST) + NATIVE_FORM + '</div></div>', sends: false},
    {name: 'scheduled time in the home compose', address: '/home', compose: withScheduledTime(NATIVE_FORM), sends: false},
    {name: 'reopened scheduled post', address: '/compose/post?scheduled_tweet_id=1234567890123456789', compose: '<div role="dialog">' + NATIVE_FORM + '</div>', sends: false},
    {name: 'reopened scheduled post without a value', address: '/compose/post?scheduled_tweet_id=', compose: '<div role="dialog">' + NATIVE_FORM + '</div>', sends: false},
    {name: 'toolbar schedule button only', address: '/compose/post', compose: '<div role="dialog">' + withScheduleToolbar(NATIVE_FORM) + '</div>', sends: true},
    {name: 'scheduled time in another compose', address: '/home', compose: withScheduledTime(NATIVE_THREAD_POST) + NATIVE_FORM, sends: true},
    {name: 'scheduled_tweet_id on another page', address: '/home?scheduled_tweet_id=1', compose: NATIVE_FORM, sends: true},
  ])("sends no scheduled post of the new client ($name)", async ({address, compose, sends}) => {
    await openCompose(address, compose, {}, false);
    const texts = [...compose.matchAll(/<textarea/g)].map((_, i) => 'Post ' + i);
    const sent = await nativeThread(texts);
    expect(sent.length).toBe(sends ? 1 : 0);
  }, 30000);

  // A scheduled post in the earlier X web client: the inline compose keeps its post button
  // (tweetButtonInline, labelled "Schedule") and shows button[data-testid="scheduledTweetIndicator"] by the editor
  it("sends no scheduled post of the earlier client", async () => {
    const indicator = '<button data-testid="scheduledTweetIndicator" type="button">Will send on Sun, Nov 29, 2026 at 6:19 PM</button>';
    expect(await sent("/home", indicator + TEXTAREA)).toBeNull();
    expect((await sent("/home", TEXTAREA))?.thread.map((p) => p.text)).toEqual(["Title https://youtu.be/abc via @YouTube"]);
    // An indicator in another compose (a dialog) does not count for the inline compose
    expect((await sent("/home", '<div role="dialog">' + indicator + '</div>' + TEXTAREA))?.thread.length).toBe(1);
  }, 30000);

  // The quote composer of the earlier X web client: a modal dialog at /compose/post whose
  // quoted post has no link and no status id in its markup; the quoted post is in the history entry's state.
  const dialog = (attachments = "") => `<div role="dialog"><div role="dialog" aria-modal="true" aria-labelledby="modal-header">
<button data-testid="app-bar-close" type="button">Close</button>
${TEXTAREA}${attachments}
<div data-testid="toolBar"><button data-testid="tweetButton" type="button">Post</button></div>
</div></div>`;
  const QUOTED_CARD = `<div data-testid="attachments"><div><div data-testid="Tweet-User-Avatar"></div>
<div data-testid="User-Name"><span>Someone</span><span>@someone</span><div><time datetime="2026-11-28T01:26:01.000Z">22h</time></div></div>
<div data-testid="tweetText"><span>quoted</span></div></div></div>`;
  const QUOTE_DIALOG = dialog(QUOTED_CARD);
  const quoteEntry = (quotedStatus) => ({ key: "abc123", state: { quotedStatus, fromApp: true, previousPath: "/home" } });
  const QUOTED = { permalink: "/someone/status/2126487744616755264", id_str: "2126487744616755264", user: { screen_name: "someone" } };

  it("sends the quoted post's URL from the history entry of the current quote composer, which shows the post without a link", async () => {
    const msg = await sent("/compose/post", QUOTE_DIALOG, { includeQuoteUrl: true }, quoteEntry(QUOTED));
    expect(msg.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [], quoteUrl: "https://x.com/someone/status/2126487744616755264" }]);
    expect((await sent("/compose/post", QUOTE_DIALOG, {}, quoteEntry(QUOTED))).thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [] }]);
  }, 30000);

  it("builds the quoted post's URL from its author and id when the entry gives no permalink, and takes only a post's path", async () => {
    const url = async (quoted) => (await sent("/compose/post", QUOTE_DIALOG, { includeQuoteUrl: true }, quoteEntry(quoted))).thread[0].quoteUrl;
    expect(await url({ id_str: "1", user: { screen_name: "someone" } })).toBe("https://x.com/someone/status/1");
    expect(await url({ ...QUOTED, permalink: "/someone/status/1/photo/1" })).toBe("https://x.com/someone/status/2126487744616755264");
    expect(await url({ permalink: "https://example.com/someone/status/1" })).toBeUndefined();
    expect(await url({ permalink: "//example.com/someone/status/1" })).toBeUndefined();
    expect(await url({ id_str: "1" })).toBeUndefined();
    expect(await url({ user: { screen_name: "someone" } })).toBeUndefined();
  }, 30000);

  it("sends no quoted post's URL from the history entries of a reply or a new post", async () => {
    const reply = dialog(`<div data-testid="tweet">replied to</div>`);
    const replyEntry = { key: "abc123", state: { inReplyToStatusId: "1", isSelfThreadReply: false, fromApp: true, previousPath: "/home" } };
    const replied = await sent("/compose/post", reply, { includeQuoteUrl: true, postReplies: true }, replyEntry);
    expect(replied.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [] }]);
    const newPost = await sent("/compose/post", dialog(), { includeQuoteUrl: true }, { key: "abc123", state: { fromApp: true, previousPath: "/home" } });
    expect(newPost.thread).toEqual([{ text: "Title https://youtu.be/abc via @YouTube", images: [] }]);
  }, 30000);

  it("takes the quoted post from the history entry only for a compose in a dialog that shows the quoted post's card", async () => {
    const quoteUrl = async (compose) => (await sent("/compose/post", compose, { includeQuoteUrl: true }, quoteEntry(QUOTED))).thread[0].quoteUrl;
    expect(await quoteUrl(TEXTAREA)).toBeUndefined();
    expect(await quoteUrl(TEXTAREA + QUOTED_CARD)).toBeUndefined();
    expect(await quoteUrl(`<form>${TEXTAREA}${QUOTED_CARD}<button data-testid="tweetButton" type="button">Post</button></form>`)).toBeUndefined();
    expect(await quoteUrl(dialog())).toBeUndefined();
    expect(await quoteUrl(dialog(`<div data-testid="attachments"><img alt=""></div>`))).toBeUndefined();
    // Two composes in one dialog: only the one that shows the card takes the entry
    const form = (card) => `<form>${TEXTAREA}${card}<button data-testid="tweetButton" type="button">Post</button></form>`;
    const sentFrom = async (index) => {
      await openCompose("/compose/post", `<div role="dialog" aria-modal="true">${form(QUOTED_CARD)}${form("")}</div>`, { includeQuoteUrl: true }, false, quoteEntry(QUOTED));
      return evaluate(`(async () => {
        document.querySelectorAll('[data-testid="tweetButton"]')[${index}].click();
        for (let i = 0; i < 100; i++) {
          const msg = __sent.find((m) => m.type === "POST_TO_BSKY");
          if (msg) return msg;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return null;
      })()`);
    };
    expect((await sentFrom(0)).thread[0].quoteUrl).toBe("https://x.com/someone/status/2126487744616755264");
    expect((await sentFrom(1)).thread[0].quoteUrl).toBeUndefined();
  }, 30000);
});
