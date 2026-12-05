# AGENTS.md — X to Bluesky Crossposter

## Project overview

A Chrome extension (Manifest V3) that hooks the X (Twitter) post button and posts the same text to Bluesky at the same time.
Zero external dependencies; every file is written from scratch. No API keys needed (the X side is a DOM hook, the Bluesky side talks the AT Protocol directly).

## Repository layout

```
x-to-bsky/
├── manifest.json        # Manifest V3 configuration
├── background.js        # Service worker: Bluesky API (auth, posting, images, threads)
├── lib.js               # Pure functions (grapheme handling, text splitting, facet parsing, URL detection, URL shortening)
├── shared.js            # Constants, icons and page language shared by content.js / options.js / popup.js (DEFAULT_SELECTORS, createIcon, renderIcons, UI_LANG, translate, applyMessages, ERROR_MESSAGES, errorText)
├── settings.js          # Where the settings are stored (chrome.storage.sync / local) and the move of the ones an earlier version kept in local; shared by background.js / content.js / options.js / popup.js
├── content.js           # Content script on x.com (post, image and thread hooks)
├── content.css          # Styles for the toast notification, badge and icons
├── popup.html           # Toolbar popup UI
├── popup.js             # Popup logic (ON/OFF toggle, i18n)
├── options.html         # Options page UI (credentials, selector settings)
├── options.js           # Options logic (credentials, selectors, i18n)
├── icons/               # 16/48/128px PNG
├── _locales/            # ja / en messages for the extension name and description (__MSG_*__ in manifest.json); default_locale is en, so any other browser language gets the English ones
├── .github/workflows/   # GitHub Actions workflows
├── docs/decisions/      # Records of closed decisions, one file per subject (EN; JA is <subject>.ja.md)
├── build.sh             # zip packaging
├── test/lib.test.js     # Vitest unit tests (lib.js)
├── test/background.test.js # Vitest: link card fetch destinations, the removal of mentions that do not exist, the move of the settings into sync when it starts, and where it reads the settings, with background.js driven through its message listener and chrome / fetch stubbed
├── test/settings.test.js # Vitest: settings.js — reads, writes, the move into sync, the changes content.js takes, the link card condition, and no other script calling a chrome.storage area itself
├── test/pages.test.js   # Vitest: popup.html / options.html run their scripts on a stand-in DOM: where they store the settings, the link card toggle without the permission, refused writes, settings changed elsewhere while they are open, and selector defaults and custom override persistence
├── test/storage-stub.js # Test helper: chrome.storage with local and sync areas, refusing sync items over QUOTA_BYTES_PER_ITEM as Chrome does
├── test/icons.test.js   # Vitest: the UI files contain no emoji, and the icon names they use exist in shared.js
├── test/hints.test.js   # Vitest: every element of class `hint` in popup.html / options.html gets the same font size and color declared in the page itself (its `<style>` rules or a style attribute), read from the markup without a browser; the thumbnail hint keeps 3:1 on the page background at the opacity options.js gives its row while link cards are off
├── test/i18n.test.js    # Vitest: popup.html / options.html / content.js use only messages that exist in Japanese and English, the pages show Japanese only as the fallback of translated elements, and every error code thrown in background.js has a message
├── test/session.test.js # Vitest: background.js refreshes the cached session while the stored handle and App Password stay the same, logs in again once either changes, and shares an authentication in flight only with calls for the same credentials, with chrome / fetch stubbed
├── test/release.test.js # Vitest: structure of the Release / Tag release workflows and the scripts in tools/
├── test/contrast.test.js # Vitest: WCAG 2.1 contrast of the color pairs the stylesheets declare: toast and options button text 4.5:1, toggle knob against the ON track 3:1
├── test/badge.test.js   # Vitest: content.js / content.css run in headless Chrome on a stand-in post button; the badge is filled with the page's background color and follows it, and follows each setting's changes in the storage area it is kept in, including changes that arrive while its first read is out and the removal of a copy left in local; and, on pages served at `https://x.com` through the DevTools Fetch domain, the post content.js sends: the share page, the DraftJS fallback's lines and the quoted post's URL, from a quoted post's link and from the history entry of the earlier client's quote composer, whose quoted post has no link. A sanitized native form fixture also checks post-button selection, live textarea values, form and image isolation, avatar exclusion, small attachments shown from a `blob:` URL, disabled controls, reply settings, the reply modal's `in_reply_to` address, the new client's thread forms, edit dialog and scheduled posts, the earlier client's scheduled posts, custom selectors, saved legacy defaults, badge clipping and class restoration, and removal of badges from buttons that no longer match. Chrome is taken from CHROME_PATH or the usual install path, and the cases are skipped by name without one
├── tools/check-tag.sh   # Release: decides whether to release from whether the run is on a tag and from the tag name
├── tools/tag-plan.sh    # Tag release: prints the tag to put on a master commit that moved the version
├── tools/verify-version.sh # Release: checks that the tag matches version / version_name in manifest.json
├── package.json         # dev dependencies (vitest)
├── PRIVACY_POLICY.md    # Privacy policy (EN; JA is PRIVACY_POLICY_JA.md)
├── README.md            # Setup steps and description of the behavior (EN; JA is README.ja.md)
└── AGENTS.md            # This file
```

## Architecture

### Data flow

```mermaid
sequenceDiagram
    participant X as x.com compose area
    participant C as content.js
    participant B as background.js
    participant P as AT Protocol (bsky.social)
    X->>C: capture phase click
    C->>B: chrome.runtime.sendMessage
    B->>P: createRecord
    P-->>B: response
    B-->>C: response
    C->>X: toast notification
```

### content.js

- Hooks the capture phase with `document.addEventListener("click", handler, true)`
- Selectors are the default definitions, overridable through the `customSelectors` setting. The defaults recognize legacy `tweetButton` / `tweetButtonInline` buttons and native `button[data-slot="xds-button"].bg-btn-primary` buttons inside a form containing `textarea[aria-multiline="true"][aria-autocomplete="list"]`. The nearest form or dialog owns its button and editors; inline buttons outside both ignore content inside forms and dialogs. A native compose form belongs to its dialog when the dialog holds two or more native compose forms and one compose toolbar among them, told by its media picker `input[type="file"][multiple]` (`MEDIA_PICKER_SELECTOR`; `isThreadDialog()`, used by `composeRoot()`): the new X web client draws each post of a thread as such a form in its compose dialog, with the toolbar and its post button ("Post all") only in the focused post's form. Native compose forms that each hold a toolbar stay apart, whatever the post button selectors are. This also applies to custom selectors. `resolveSelectors()` treats the saved legacy post-button default as the current default; the options page displays the same resolved values and saves only fields that differ from current defaults. Disabled buttons are ignored
- Text extraction: legacy composers increment `tweetTextarea_${n}` from 0; native composers enumerate the matching textareas in the clicked form, or, for a thread of the new X web client, in every native compose form of the thread dialog, in document order. A custom textarea selector without `${n}` enumerates its matches in document order. Mixed indexed and unindexed selector branches enumerate each matched editor once per click in document order, including numbered editors that overlap an unindexed branch. `readEditorText()` reads a native textarea's current `value` or a DraftJS editor's blocks
- Image extraction: captures the `<img>` elements near the textarea as base64 through a canvas (synchronous). Images with `object-fit: cover` are cropped to the visible area with `getVisibleRect()` before capture. The search does not cross another editor or compose boundary, and stays in a thread post's own native compose form; `.x-avatar` and legacy avatar containers are excluded. Images under 80px on a side (`MIN_IMAGE_PX`) are skipped as icons, except those shown from a `blob:` URL, as X shows the files the user attaches (the earlier X web client's `[data-testid="attachments"]`; measured 2026-12-05), which are taken whatever their size. The capture result includes `width`/`height`, which are sent to Bluesky as the AT Protocol `aspectRatio` field
- Fallback: `.DraftEditor-root [data-text="true"]`. Each DraftJS editor (`.DraftEditor-root`) the selector finds elements in is read with `readEditorText()`, the function the textarea path reads with: its `[data-block]` lines in document order, a line without leaves as an empty line
- Quoted post: when `includeQuoteUrl` is ON, the X link of the quoted post is sent as `quoteUrl` of the first post, apart from its text; background.js adds it on a line of its own after the text. `extractQuoteUrl()` looks in the compose, or, for a thread of the new X web client, in the first post's own form, and takes it from the `quoteTweetLink` selector, else, for a compose in a dialog that shows the quoted post's card (`QUOTED_CARD_SELECTOR`: `[data-testid="attachments"] [data-testid="User-Name"]` in the clicked compose), from the history entry X opens the quote composer with (`quotedStatusUrl()`: `history.state.state.quotedStatus`, by its `permalink`, or else by `user.screen_name` and `id_str`; the earlier X web client shows the quoted post in the dialog with no link and no status id), else from a status link near the editor
- Share page: `extractShare()` gives `{ via, text: null }` on `/intent/post` and `/intent/tweet` with `via` in the address, and `{ via: null, text }` on `/compose/post` with `text` in the address; it is sent as `share` of the first post of the compose (the first native textarea, `tweetTextarea_0`, or the fallback), before the posts without text or images are dropped. The earlier X web client keeps `via` in the address while composing (`x.com/intent/post?url=…&text=…&via=YouTube`); the new one opens `/compose/post?text=…` with the whole text, "via @name" included
- Reply detection: `isReplyContext()` detects whether the post is a reply to an existing post. On `/compose/post`, `/intent/post` or `/intent/tweet` whose address has a post id in `in_reply_to` (a decimal number from 1 to 2^63 - 1, what the new X web client's compose page takes; any other value, an empty one included, makes a new post there), any compose counts as a reply: the new X web client opens its reply modal at `/compose/post?in_reply_to=<post id>` and renders no `[data-testid="tweet"]` for the post replied to, and an X share link can carry it (`/intent/post?in_reply_to=…`). In a modal, the presence of the replied-to tweet `[data-testid="tweet"]` counts, with quote reposts excluded. The inline compose on a `/status/` page counts as a reply. The clicked button identifies the compose dialog regardless of the text extraction path. When `postReplies` is OFF (the default), replies are not cross-posted
- Edit detection: `isEditContext()`: on `/compose/post` with `edit_tweet_id` in the address, where the new X web client opens its edit dialog of an existing post (any value makes it an edit there), the click sends nothing, whatever `postReplies` is. Bluesky has no edit, and a new post would repeat the one already sent
- Schedule detection: `isScheduledContext()`: the click sends nothing, whatever the settings, when X sends the post later. The earlier X web client shows `button[data-testid="scheduledTweetIndicator"]` (`SCHEDULED_INDICATOR_SELECTOR`, "Will send on …") in the clicked compose and keeps its post button. The new X web client: on `/compose/post` with `scheduled_tweet_id` in the address (a scheduled post reopened; any value), or when the clicked compose holds a `button` without `aria-label` that contains `[data-icon="icon-calendar-schedule"]` (`SCHEDULE_ICON_SELECTOR`), the scheduled-time button that client shows once a time is set; its toolbar's schedule button holds the same icon and has an `aria-label`
- A badge with the butterfly SVG icon (`createIcon("butterfly")`) is added to the post buttons dynamically with a MutationObserver. It is shown only when crossposting is ON and credentials are set, and the badges on existing buttons are also added or removed when `crosspostEnabled` / `bskyHandle` / `customSelectors` change. The badge is a disc with a `#0085ff` border over the button's top-right corner, filled with the page's background color: `syncBadges()` reads `document.body`'s background color and sets it as `--xtobsky-ground` on every badge, so the fill follows a theme change at the next DOM change. The badge sits inside the button, so it takes the opacity X gives a disabled button. While a badge is present, `xtobsky-post-button` makes the button positioned and its overflow visible; each badge sync restores that class if X removed it, and buttons that no longer match lose both the badge and class. The observer watches child changes and the class, id, data-testid, data-slot, aria-multiline and aria-autocomplete attributes
- A toast notification shows the result of the Bluesky post (success: blue + check SVG icon, failure: red, with the number of thread posts). The toast texts and the badge title are in Japanese or English by `UI_LANG`, and an error from background.js is shown with `errorText()`
- Initial state: read directly with `readSettings()` (settings.js; no service worker startup needed). `storage.onChanged` keeps every setting in sync in real time, including the changes Chrome sync brings from another Chrome: each setting's changes are taken in the area it is kept in (`settingChanges`), and a synced setting whose copy in local changes (`localCopyChanges`) is read again. `takeSettings()` is the one place stored values become the page's state, and a read takes a setting only where no change arrived for it while the read was out (a change of its copy in local counts too)
- Service worker startup: `sendMessageWithWakeup()` pings with `GET_STATUS` before sending the actual message. Has a 1-second timeout fallback. Non-idempotent messages are not retried
- Extension context invalidation guard: a `chrome.runtime?.id` check prevents silent failures after a reload

### background.js

- `createSession()`: authentication + session cache. The cached session is refreshed only while the stored handle and App Password are the ones it was logged in with; otherwise it logs in again with the stored ones. A call shares the authentication in flight for the same credentials, and with other credentials authenticates once that one has ended. A clear error message on 401
- Errors are thrown as `CodedError` with a `code` and the API's reason as `detail`, and a failed response carries both. The extension pages turn them into Japanese or English text with `ERROR_MESSAGES` in shared.js
- `lookupHandle(handle)`: asks `resolveHandle`; the DID, null when the service answers HTTP 400 (the handle does not resolve), and undefined when it could not be asked or failed
- `resolveMentionFacets()`: resolves mention handles → DIDs
- `removeUnresolvableMentions(text, via)`: removes the mentions `lookupHandle` reports as null; a mention of `via.account` (compared without case) is removed with the words of the "via @name" X adds after the shared link (`sharedViaAttribution`), when they are `via.phrase` or `via.phrase` is null, and any other mention alone. A mention whose lookup gave undefined is kept. `postThread` runs it on each post before URL shortening when `removeInvalidMentions` is ON, with the "via @name" of the post's `share` (`shareVia`: `{ account: share.via, phrase: null }`, or else `viaAttributionIn(share.text)`); it then adds the post's `quoteUrl`. A post left with no text and no images is dropped, and a thread with no post left fails with `nothingToPost`
- `uploadImage(base64Data, mimeType, accessJwt)`: uploads an image with `com.atproto.repo.uploadBlob`
- `fetchOgpMetadata(url)`: fetches OGP metadata from any URL (stream-reads only the head)
- `uploadThumbnail(imageUrl, accessJwt)`: downloads an image URL and uploads it to Bluesky. Images over 1MB are shrunk with `downscaleToJpeg` before sending (because the Bluesky lexicon limits `embed.external.thumb` to 1,000,000 bytes)
- `downscaleToJpeg(buf, contentType)`: resizes to 1000px or less with `createImageBitmap` + `OffscreenCanvas` + `convertToBlob` and re-encodes as JPEG (quality lowered step by step from 0.85 to 0.4). Works in a Service Worker too. Returns null when it cannot fit in 1MB, falling back to no thumbnail
- `fetchYouTubeOEmbed(videoUrl)`: gets the title, author and thumbnail URL from YouTube oEmbed
- `buildLinkEmbed(url, accessJwt, includeThumbnail = true)`: builds a link card (`app.bsky.embed.external`). YouTube URLs (`YOUTUBE_RE`) get the title, description and thumbnail from oEmbed, other URLs from OGP metadata. When `includeThumbnail` is false, no thumbnail is attached. The page and the thumbnail are fetched only when their URL passes `isPublicHttpUrl` and `hasHostPermission`, with `redirect: "error"` (a page or thumbnail that redirects gives no card data or thumbnail), and a thumbnail response that is not `image/*` is not uploaded
- `createPost(text, images, parent, root, sess, urlEntries)`: supports image embeds, link cards and the reply chain. `sess` is the session reused within a thread, `urlEntries` is the list of shortened URLs from `shortenUrlsInText`
- `postThread(thread)`: thread posting with URL shortening + automatic splitting + reply chain
- Message handlers: `POST_TO_BSKY`, `TEST_LOGIN`, `GET_STATUS`

### lib.js

- `segmentGraphemes(text)` / `countGraphemes(text)`: exact per-grapheme handling with `Intl.Segmenter`
- `splitText(text)`: splits text over 300 graphemes automatically at line breaks and spaces. Prevents hard cuts inside URLs
- `shortenUrlsInText(text)`: converts the URLs in text over 300 graphemes to a shortened display. Removes `http(s)://` and replaces whatever exceeds `URL_DISPLAY_LIMIT` graphemes with `...`. Returns `{ text, urlEntries }`
- `buildShortenedUrlFacets(text, urlEntries)`: generates the facets for shortened URLs. `uri` keeps the original URL
- `parseFacets(text)`: no lookbehind. Detects boundaries with `(^|\s)` and corrects the offsets. A mention is a `findMentions` token whose whole name is a valid handle (`HANDLE_RE`), so no part of an X username such as `@alice.test_x` is linked
- `findMentions(text)` / `removeMentions(text, mentions)`: the `@name` ranges in text, and the text without the given ranges and the spaces that separated them from the text around. A name is a run of letters, digits, `_`, `.` and `-` without a trailing `.` or `-` and without two or more dots in a row, so an X username with `_` is found whole
- `withViaAttribution(text, mention)`: the range of the "via @name" X adds at the end of a post shared with an X share link that names a `via` account (YouTube's share button: `Title https://youtu.be/… via @YouTube`), when `mention` is its name; otherwise the mention's range. It matches only when the text ends with one of `VIA_ATTRIBUTION_FORMS` (the `[before, after]` words around `@name`, one pair per form) and the form starts the text or follows whitespace, so words around a mention in any other form stay. The forms are X's translations of that phrase in its web clients: the value of `via @{screenName}` in the new client's `https://abs.twimg.com/x-web/x-web/assets/messages-logged-in-<language>-<hash>.json`, and the message `b2e94283` (`viaScreenName`) in the earlier client's `https://abs.twimg.com/responsive-web/client-web/i18n/<language>.<hash>.js`. `sharedViaAttribution(text, mention)`: that range when the text before it ends where a link or a hashtag ends, as `parseFacets` finds them (`endsWithLinkOrTag`; X puts the phrase after the shared link and its hashtags), or null. `viaAttributionIn(text)`: the account and the words of such a phrase at the end of `text`, or null
- `extractFirstUrl(text)`: finds the first URL in the text (removing trailing punctuation)
- `calcCoverRect(nw, nh, dw, dh, objectPosition)`: computes the visible-area crop for `object-fit: cover` (pure function; the same algorithm as `getVisibleRect` in content.js)
- `isPublicHttpUrl(url)`: whether a URL is http(s) with a host, as written in the URL, outside the user's machine and local network. Rejects `localhost` / `*.localhost` / `*.local`, single-label names, and IP literals in the unspecified, private, shared (CGNAT), loopback, link-local, site-local and unique-local ranges, including IPv4-mapped IPv6
- `isWebStoreUrl(url)`: whether a URL is https on a Chrome Web Store host (`WEB_STORE_HOSTS`: `chrome.google.com`, `chromewebstore.google.com`) or a subdomain of one. Chrome blocks extension requests to these whatever host permissions the extension holds, while `chrome.permissions.contains` still reports `<all_urls>` as covering them

### Credential storage

- The keys in `SYNCED_SETTING_KEYS` (settings.js) — `crosspostEnabled`, `customSelectors`, `includeQuoteUrl`, `postReplies`, `removeInvalidMentions`, `includeLinkCard` and `linkCardThumbnail` — are saved in `chrome.storage.sync`, which Chrome sync, when the user has it on, carries to the other Chromes signed in to the same account. The keys in `LOCAL_SETTING_KEYS` — `bskyHandle` and `bskyAppPassword` — are saved in `chrome.storage.local`, so each Chrome can use its own Bluesky account; they leave the computer only for bsky.social. A setting added later goes into one of the two lists and is read and written through `readSettings` / `writeSettings` / `removeSettings`, which reject a key in neither; `test/settings.test.js` fails on a script other than settings.js that calls a `chrome.storage` area itself
- settings.js is loaded as a classic script by content.js (manifest `content_scripts`), popup.html and options.html, and imported by background.js, so it puts its names on `globalThis`
- `readSettings(keys)`: a synced key is read from sync; while sync does not hold it, from local (where an earlier version kept it); and, when neither read found it, from sync once more (the move may have landed between the two reads). A local key is read from local
- `writeSettings(items)` / `removeSettings(keys)`: the synced keys go to sync (and their local copy is removed), the local keys to local. They run under the Web Lock `SETTINGS_LOCK`, which the service worker and the extension pages share, so a write never lands inside the move. A write sync refuses rejects with Chrome's message: an item over `QUOTA_BYTES_PER_ITEM` (8192 bytes of key and JSON; a `customSelectors` set can reach it), or more than `MAX_WRITE_OPERATIONS_PER_MINUTE` (120) / `_PER_HOUR` (1800) writes. options.js shows it under the credentials, the selectors or the toggles, and popup.js under its toggle; a refused toggle shows the stored setting again. While open, the options page shows its toggles as stored again when their settings change in another tab or another Chrome (its text fields keep what is typed), and the popup does the same for its toggle, whose reads do not undo a change that arrived while they were out
- `settingChanges(changes, areaName)`: the part of a `storage.onChanged` event that changes settings stored in that area. `localCopyChanges(changes, areaName)`: the synced keys an event in local changes, which read as `readSettings` now gives them (sync's value where sync holds one, so the move removing a copy from local is no change)
- `moveSettingsToSync()`: background.js runs it at every service worker start. Each synced key local holds is written to sync, unless sync already holds it (from another Chrome), and is then removed from local; a key sync refuses stays in local, where `readSettings` still reads it, and is tried again at the next start. The link card settings of an earlier version (`includeYouTubeCard` / `youtubeCardThumbnail`) are first renamed in local to `includeLinkCard` / `linkCardThumbnail` and then moved as those; where local holds `includeLinkCard`, they are dropped
- Uses an App Password (not the main password; OAuth is not used)
- `host_permissions`: `bsky.social`, `*.bsky.network`
- `optional_host_permissions`: `<all_urls>` — web access permission is granted all at once when the link card feature is enabled on the options page of a Chrome, and removed from that Chrome when it is disabled there. The permission is checked in each Chrome: `linkCardsOn()` (settings.js) holds only where `includeLinkCard` is set and that Chrome holds `<all_urls>`, and background.js makes a link card only then. The options page shows the toggle as `linkCardsOn()` gives it and does not write `includeLinkCard` when the permission is missing or refused, since the stored value may be another Chrome's. background.js also fetches a page or thumbnail only when `hasHostPermission()` allows its URL; `hasHostPermission()` returns false for Chrome Web Store URLs (`isWebStoreUrl`)

## Coding conventions

- No external libraries or build tools. Plain JS only
- Semicolons used; quote style is not unified (manifest is standard JSON)
- Functions have JSDoc comments

## Documentation and language

- **Override of the global CLAUDE.md's 「ドキュメント」 language rule**: this file is written entirely in English, and the README is maintained in English and Japanese, English first: `README.md` / `README.ja.md`. The pair cross-links at the top and keeps the same sections in the same order
- `PRIVACY_POLICY.md` keeps its path because the Chrome Web Store listing links to it by path (`https://raw.githubusercontent.com/semnil/x-to-bsky/master/PRIVACY_POLICY.md`). `PRIVACY_POLICY_JA.md` keeps its name because `PRIVACY_POLICY.md` points at it
- `AGENTS.md` is English only and has no Japanese counterpart
- `docs/decisions/` holds the records of closed decisions (what was decided, why, and what was rejected), English at `<subject>.md` with the Japanese counterpart at `<subject>.ja.md`. The pair cross-links at the top and keeps the same sections in the same order. The other documents describe the current state only
- Commit messages and PR titles and bodies are written in English, with the Conventional Commits prefixes the history uses (`feat:` / `fix:` / `refactor:` / `docs:` / `ci:` / `chore:` / `test:`). Earlier commits written in Japanese are not rewritten

## Known limitations

- **Image capture**: capture goes through a canvas, so cross-origin images (pbs.twimg.com etc.) may fail with a tainted canvas. blob: URLs (local attachments) have no problem
- **Long URLs**: URLs in text over 300 graphemes are converted to a shortened display (`http(s)://` removed + whatever exceeds `URL_DISPLAY_LIMIT` graphemes replaced with `...`). The facet URI keeps the original URL, so the link stays clickable
- **Threads**: posts become a reply chain on Bluesky only when several posts are created at once with X's "+" button. Adding to a thread by replying to an existing post is not supported, because the corresponding parent post on Bluesky cannot be identified
- **Quote reposts**: by default only the comment text is posted. Enabling it in "Post Options" on the options page appends the X link of the quoted post to the end of the text. In the new X web client, the quoted post is not taken from the quote dialog's address (`quote_tweet_id`; `docs/decisions/quoted-post.md`), so the link is added only where the compose holds a link to the quoted post
- **Edits**: in the new X web client, an edit of an existing post (`/compose/post?edit_tweet_id=…`) is not sent to Bluesky, which has no edit
- **Scheduled posts**: a scheduled post is not sent to Bluesky, neither when it is scheduled nor when X sends it. The extension sees only the click, which happens when the post is scheduled
- **Replies**: replies to existing posts are not cross-posted to Bluesky by default. Enabling "Post replies to Bluesky" in "Post Options" on the options page cross-posts the reply text too, as an independent new post (it does not become a reply chain on Bluesky and is not tied to the post replied to on X)
- **Link cards**: for a post that contains a URL and has no image, a link card with a thumbnail is generated automatically from OGP metadata. Pages without OGP tags use the HTML `<title>` / `<meta name="description">` instead, and fall back to a card without a title if no title can be obtained. Disabled by default; web access permission is granted all at once when it is enabled on the options page (removed automatically when disabled there). The setting is synced, and the permission is checked in each Chrome: a Chrome that does not hold the permission makes no card, and its options page shows link cards off. URLs whose host is written as localhost, a local name or a local IP address (the ones `isPublicHttpUrl` rejects) get no card data and no thumbnail, and so do pages and thumbnails that redirect. Chrome Web Store URLs (the ones `isWebStoreUrl` matches) are not fetched either, and get no card data and no thumbnail
- **Reposts**: they involve no text input, so the extension does nothing (intended)

## How to test

Automated tests (what CI runs on every push and pull request to master):

```bash
npm install   # first time only
npm test      # vitest run — lib and settings unit tests, background.js and the pages on stubbed chrome APIs, the icon / i18n / contrast / workflow-structure checks, and the badge in headless Chrome
```

Vitest excludes `.github/tests/`; the `Issue auto-assignment` workflow runs its Node tests with `node --test .github/tests/issue-auto-assign.test.cjs` on pull requests.

Manual testing in the browser:

1. Install from the Chrome Web Store, or `chrome://extensions` → Developer mode → load the folder
2. Set the Bluesky App Password on the options page → Test Connection
3. Make a test post on x.com → check the post on Bluesky
4. Post with an image → check that the image is shown on Bluesky
5. Thread post (several tweets with X's "+" button) → check that it becomes a reply chain on Bluesky too
6. Test with more than 300 characters → check that it is split automatically and posted as a thread
7. Turn it OFF in the popup → check that posting does not send anything to Bluesky
8. Reply to an existing post → by default it is not posted to Bluesky. Check that it is posted once "Post replies to Bluesky" is turned ON in the settings
9. Advanced on the options page → check that changing and resetting the selectors takes effect
10. Enable link cards in the settings → check that the permission dialog is shown and the toggle turns ON after granting
11. Test post with a URL → check that a link card with a thumbnail is shown on Bluesky
12. Test post with the URL of a page that has neither `og:title` nor an HTML `<title>` → check that a link card without a title is generated (for a page with only `<title>`, that title is used)
13. Disable link cards in the settings → check that no card is generated
14. Disable thumbnails in the settings → check that the card has only a title
15. Turn on "Remove mentions that do not exist" and post `hello @no-such-handle.invalid` → check that Bluesky shows `hello`; a mention of an existing handle stays a link. Share a YouTube video to X with YouTube's share button and post it → check that Bluesky shows the title and the URL without `via` / `より` after them
16. In two Chromes signed in to the same account with sync on, change a post option in one → check that the other Chrome's options page shows it, and that the handle and the App Password are not carried over
17. Edit one of your posts on X where X offers editing (in the new X web client, `x.com/compose/post?edit_tweet_id=…`) and click "Update" → check that nothing is posted to Bluesky
18. Schedule a post on X and click "Schedule" → check that nothing is posted to Bluesky, neither then nor when X sends the post

Before testing the folder loaded unpacked, disable the copy installed from the Chrome Web Store in `chrome://extensions`. While the store copy is enabled, it runs on x.com as well, and what a post shows can come from its code instead of the changed code.

A change to what the popup, the options page, the badge or the toast shows also needs the screenshots of the Chrome Web Store listing remade. They are made outside this repository, and no test notices when they are out of date.

## Build

```bash
chmod +x build.sh
./build.sh
# → produces x-to-bsky-v${VERSION}.zip (VERSION is read from manifest.json)
```

Merging a version-bump PR (a PR that changes only `version` / `version_name` in manifest.json) is the release. When CI succeeds on a push to master, `.github/workflows/tag-release.yaml` runs, and `tools/tag-plan.sh` compares the manifest.json of that commit and of its parent. If the version (`version_name` when present, otherwise `version`) has moved, it puts the `v<version>` tag on that commit, pushes it, and starts `release.yaml` on that tag. A push that does not move the version does nothing. If a tag with the same name exists on a different commit, it fails and does not move the tag.

`.github/workflows/release.yaml` starts only with `workflow_dispatch`, and releases when started on a tag (from `tag-release.yaml`, or by hand). Pushing a tag by hand does not start it. After the same tests as CI, it builds the zip with `build.sh`, and after uploading it, compares the file name and sha256 of the downloaded zip before creating a draft Release with the zip attached. A manual start on a branch goes as far as the comparison and does not create a Release. A prerelease tag must match `version_name` in manifest.json.
