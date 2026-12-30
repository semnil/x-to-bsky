# AGENTS.md — X to Bluesky Crossposter

## Project overview

A Chrome extension (Manifest V3) that hooks the X (Twitter) post button and posts the same text to Bluesky at the same time.
Zero external dependencies; every file is written from scratch. No API keys needed (the X side is a DOM hook, the Bluesky side talks the AT Protocol directly).

## Build

```bash
chmod +x build.sh
./build.sh
# → produces x-to-bsky-v${VERSION}.zip (VERSION is read from manifest.json)
```

Merging a version-bump PR (a PR that changes only `version` / `version_name` in manifest.json) is the release. A tag pushed by hand starts nothing: `.github/workflows/release.yaml` starts only with `workflow_dispatch`, which `tag-release.yaml` does on the tag it puts on the merged commit.

Before you change the release flow or start a release by hand, read the comments in `.github/workflows/tag-release.yaml`, `.github/workflows/release.yaml` and the scripts in `tools/`.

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
├── build.sh             # zip packaging
├── test/                # Vitest tests, their fixture and their storage stand-in; the comment at the top of each test file says what it checks
├── tools/               # Scripts the Release and Tag release workflows run
├── docs/                # Manual test steps (EN; JA is `*.ja.md`)
├── package.json         # dev dependencies (vitest)
├── PRIVACY_POLICY.md    # Privacy policy (EN; JA is PRIVACY_POLICY_JA.md)
├── README.md            # Setup steps and description of the behavior (EN; JA is README.ja.md)
└── AGENTS.md            # This file
```

## Architecture

What a function does, and what it relies on in X, in Bluesky or in Chrome, is in the comments above it and above the constants it uses. Read them before you change the function or treat what it does as a bug. The sections below hold the rules that reach across functions and files.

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

- **Selectors**: the defaults of the selectors a user can override (`customSelectors`) live only in `DEFAULT_SELECTORS` in shared.js, and both content.js and the options page take the effective ones from `resolveSelectors()`
- **Sending**: a message that is not idempotent, such as `POST_TO_BSKY`, is never sent again (`sendMessageWithWakeup()`): a second `POST_TO_BSKY` could post twice
- **Edits and scheduled posts**: an edit made in the new X web client's edit dialog (`/compose/post?edit_tweet_id=…`, `isEditContext()`) and a scheduled post (`isScheduledContext()`) are never sent, whatever the settings
- **Replies**: a reply to an existing post is sent only when `postReplies` is ON; it is OFF by default (`isReplyContext()`)
- **Quoted post**: when `includeQuoteUrl` is ON, the X link of the quoted post is sent as `quoteUrl` of the first post, apart from its text. The places it is taken from are in the comments of `extractQuoteUrl()` and `quotedStatusUrl()`; the address of the new X web client's quote dialog (`quote_tweet_id`) is not one of them
- **Image crop**: `getVisibleRect()` uses the same algorithm as `calcCoverRect()` in lib.js, the copy that `test/lib.test.js` tests
- **Badge and toast**: before you change how they look or when they are shown, read the comments in content.css and above `syncBadges()`, `injectBadge()` and `showToast()`

### background.js

- **Session**: the cached session is refreshed only while the stored handle and App Password are the ones it was logged in with; otherwise it logs in again with the stored ones. An authentication in flight is shared only by calls for the same credentials (`createSession()`)
- **Errors**: thrown as `CodedError`, and every `code` has a Japanese and an English message in `ERROR_MESSAGES` in shared.js
- **Link cards**: the linked page and the thumbnail are fetched only when their URL passes `isPublicHttpUrl()` and `hasHostPermission()`, and without following redirects (`buildLinkEmbed()`)

### lib.js

- Holds the pure functions: no DOM and no `chrome` APIs. Their tests are in `test/lib.test.js`
- Bluesky's limit of 300 counts graphemes, so text is measured with `countGraphemes()` / `segmentGraphemes()`, not by its `length`
- The comment above `VIA_ATTRIBUTION_FORMS` says where X's words around "via @name" come from. Read it when they change or a language is missing

### Credential storage

- `bskyHandle` and `bskyAppPassword` stay in `chrome.storage.local`, so each Chrome can use its own Bluesky account; they leave the computer only for bsky.social
- The other settings are in `chrome.storage.sync`. A setting added later goes into one of the two lists in settings.js, `SYNCED_SETTING_KEYS` or `LOCAL_SETTING_KEYS`, and is read and written through `readSettings` / `writeSettings` / `removeSettings`, which reject a key in neither; `test/settings.test.js` fails on a script other than settings.js that calls a `chrome.storage` area itself
- Uses an App Password (not the main password; OAuth is not used)
- `host_permissions`: `bsky.social`, `*.bsky.network`
- `optional_host_permissions`: `<all_urls>` — it is requested when the link card feature is enabled on the options page of a Chrome, and removed from that Chrome when it is disabled there
- `includeLinkCard` is synced and the permission is not, so link cards are made only where `linkCardsOn()` (settings.js) holds. The options page shows the toggle as `linkCardsOn()` gives it and does not write `includeLinkCard` when the permission is missing or refused, since the stored value may be another Chrome's
- Before you change where a setting is stored, how the settings of an earlier version are moved, or what happens to a write that sync refuses, read the comments in settings.js

## Coding conventions

- No external libraries or build tools. Plain JS only
- Semicolons used; quote style is not unified (manifest is standard JSON)
- Functions have JSDoc comments

## Documentation and language

- **Override of the language rule in the global rules' `rules-documents.md`**: this file is written entirely in English, and the README and the documents in `docs/` are maintained in English and Japanese, English first: `README.md` / `README.ja.md`, `docs/<name>.md` / `docs/<name>.ja.md`. Each pair cross-links at the top and keeps the same sections in the same order
- `PRIVACY_POLICY.md` keeps its path because the Chrome Web Store listing links to it by path (`https://raw.githubusercontent.com/semnil/x-to-bsky/master/PRIVACY_POLICY.md`). `PRIVACY_POLICY_JA.md` keeps its name because `PRIVACY_POLICY.md` points at it
- `AGENTS.md` is English only and has no Japanese counterpart
- The documents describe the extension as it is. Closed decisions, what was rejected and what led to them are not written in this repository
- Commit messages and PR titles and bodies are written in English, with the Conventional Commits prefixes the history uses (`feat:` / `fix:` / `refactor:` / `docs:` / `ci:` / `chore:` / `test:`). Earlier commits written in Japanese are not rewritten

## Known limitations

Before you treat a behavior as a bug, read "Known limitations" in README.md.

## How to test

Automated tests (what CI runs on every push and pull request to master):

```bash
npm install   # first time only
npm test      # vitest run — lib and settings unit tests, background.js and the pages on stubbed chrome APIs, the icon / i18n / contrast / workflow-structure checks, and the badge in headless Chrome
```

Vitest excludes `.github/tests/`; the `Issue auto-assignment` workflow runs its Node tests with `node --test .github/tests/issue-auto-assign.test.cjs` on pull requests.

Manual testing in the browser: when you check in Chrome a change to what the extension sends, stores or shows, take the steps from `docs/manual-test.md`.

Before testing the folder loaded unpacked, disable the copy installed from the Chrome Web Store in `chrome://extensions`. While the store copy is enabled, it runs on x.com as well, and what a post shows can come from its code instead of the changed code.

A change to what the popup, the options page, the badge or the toast shows also needs the screenshots of the Chrome Web Store listing remade. They are made outside this repository, and no test notices when they are out of date.
