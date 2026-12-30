# X to Bluesky Crossposter

> 日本語版は [README.ja.md](README.ja.md) を参照してください.

A Chrome extension (Manifest V3) that hooks the X (Twitter) post button and posts the same text and images to Bluesky at the same time.

## Features

- **Simultaneous text posting**: posting on x.com also posts to Bluesky automatically
- **Images**: attached images (up to 4) are uploaded to Bluesky at the same time
- **Threads**: X thread posts are reproduced as a Bluesky reply chain
- **Automatic split beyond 300 characters**: text over Bluesky's 300-grapheme limit is turned into a thread automatically. Long URLs are shown shortened (the link still goes to the original URL)
- **Rich text**: URLs, mentions (@handle → DID resolution) and hashtags are detected automatically
- **Link cards** (off by default): a link card with a thumbnail is attached automatically to posts that contain a URL (generated from OGP metadata)
- **Japanese / English**: switches automatically with the browser's language setting
- **DOM selector settings**: the selectors can be updated by hand when X changes its DOM
- **Zero external dependencies**: no npm packages or CDNs. All code is written from scratch

## Setup

### 1. Install the extension

Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/x-to-bluesky-crossposter/mbbbnhfamflofopokhphhkinpggkogke)

> **To use the development version**: `chrome://extensions` → turn Developer mode ON → "Load unpacked" and select this repository's folder

### 2. Create a Bluesky App Password

1. Sign in to [bsky.app](https://bsky.app)
2. **Settings** → **Privacy and security** → **App passwords**
   (JA: 設定 → プライバシーとセキュリティ → アプリパスワード)
3. Create a new App Password and copy it

### 3. Enter your credentials

1. Right-click the extension icon → "Options" (or 「設定を開く」 (Open settings) in the extension popup)
2. Enter your Bluesky handle and App Password
3. Check with "Test Connection" → "Save"

With Chrome sync on, the post options, the link card options and the selectors are carried to the other Chromes signed in to the same account. The handle and the App Password are not: enter them in each Chrome, so each Chrome can use its own Bluesky account.

### 4. Use it

- Post on x.com as usual → it is posted to Bluesky at the same time
- Turn it ON/OFF with the toggle in the popup
- A butterfly badge is shown on the post button (when ON)

## How it works

```
[x.com compose area] → content.js (capture phase click)
  → extracts text, images and threads synchronously
  → chrome.runtime.sendMessage → background.js
  → AT Protocol (bsky.social) → createRecord
  → content.js → toast notification
```

- `content.js` listens for clicks on x.com during the capture phase. When the user clicks the post button, it reads the text and images synchronously.
- `background.js` authenticates with Bluesky and publishes the post using the AT Protocol. It marks URLs, mentions and hashtags in the text with metadata called facets.

## Build

```bash
chmod +x build.sh
./build.sh
# → produces x-to-bsky-v${VERSION}.zip (VERSION is read from manifest.json)
```

## File layout

```
x-to-bsky/
├── manifest.json        # Manifest V3 configuration
├── background.js        # Service worker (Bluesky API)
├── shared.js            # Shared constants (DOM selectors)
├── settings.js          # Where the settings are stored
├── content.js           # x.com content script
├── content.css          # Toast and badge styles
├── popup.html/js        # Toolbar popup (toggle)
├── options.html/js      # Options page (credentials, selectors)
├── icons/               # Extension icons
├── build.sh             # zip packaging
└── README.md
```

## Security

- The handle and the App Password are stored in `chrome.storage.local` on this computer. Only this extension can access them
- The other settings are stored in `chrome.storage.sync`. With Chrome sync on, Chrome sends them to Google's sync service to share them with the other Chromes signed in to the same account
- The only destination the extension sends to is `bsky.social` (with link cards enabled, the OGP metadata and thumbnail of the target URL are also fetched)
- The App Password can be revoked at any time in Bluesky's settings
- Every source file is public. No third-party dependencies

## Known limitations

- **Image capture**: capture goes through a canvas, so cross-origin images (such as those on `pbs.twimg.com`) taint the canvas and may fail to be captured. Files attached from the computer (`blob:` URLs) do not have this problem
- **Long URLs**: in text over 300 characters, URLs are shown without `http(s)://` and with `...` in place of the end of a long one. The link still goes to the original URL
- **No video**: posting videos at the same time is not supported
- **Threads**: supported only when several posts are created at once with the "+" button. Adding to a thread by replying to an existing post is not supported, because the corresponding parent post on Bluesky cannot be identified
- **Quote reposts**: only the comment text by default. Enabling it in "Post Options" in the settings adds the X link of the quoted post to the end of the text. In the new X web client, the quoted post is not taken from the address of the quote dialog (`quote_tweet_id`), so the link is added only where the compose holds a link to the quoted post
- **Edits**: an edit of an existing post made at `x.com/compose/post?edit_tweet_id=…` is not sent to Bluesky, where posts cannot be edited
- **Scheduled posts**: a post scheduled on X is not sent to Bluesky, neither when it is scheduled nor when X sends it. The extension sees only the click, which happens when the post is scheduled
- **Replies**: replies to existing posts are not cross-posted by default. Enabling "Post replies to Bluesky" in the settings cross-posts the reply text as a new post as well. That post stands on its own: it does not become a reply on Bluesky and is not tied to the post replied to on X
- **Link cards**: off by default. On posts with images, the images take priority (the two embeds cannot coexist). Sites without OGP get the page's title and description instead, and the card has no title if there is no title either. Web access permission is granted when the feature is enabled on the options page (removed automatically when it is disabled there). The setting is synced, and the permission is checked in each Chrome: a Chrome without the permission makes no link card and shows the setting off until it is enabled there. Pages and thumbnail images whose URL names localhost, a private IP address or a similar local address are not fetched, and neither are Chrome Web Store pages and images (`chromewebstore.google.com` / `chrome.google.com`), which Chrome does not let extensions read; pages and images that redirect to another URL get no title, description or thumbnail
- **Reposts**: they involve no text input, so the extension does nothing (intended)
- **Mentions**: only handles that exist on Bluesky are resolved to DIDs. Enabling "Remove mentions that do not exist" in the settings removes the other `@handle` strings from the text before posting. When a post is written on X's share page opened from another site and the removed mention is the account X adds at the end of it, right after the shared link or its hashtags (`via @YouTube` when sharing from YouTube; X writes it in the language of its display, such as `@YouTubeより` in Japanese), the words X puts with it are removed too; words around any other mention, and the same words written in a post not opened from a share page, are left in. A handle that could not be checked (network error, service error) is left in. If nothing is left to post, the post fails with a message

## Disclaimer

This extension is an open-source project intended for personal use. Please note the following.

- **X (Twitter)**: X's Terms of Service broadly restrict accessing the service by automated means and redistributing content. This extension reads the DOM to cross-post, so it may fall into a gray area under the Terms of Service.
- **Bluesky**: authentication currently uses an App Password, but Bluesky recommends moving to OAuth. App Passwords may be restricted in the future.
- **Link cards**: when generating a link card, the extension fetches the target site's OGP metadata and thumbnail image and uploads them to Bluesky. Rehosting thumbnail images may conflict with each site's terms of use. You can turn thumbnails off in the settings (title only).

Use this extension at your own risk. Check each platform's terms of use and use it with an understanding of the risks.
