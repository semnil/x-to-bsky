# Mention decisions

> 日本語版は [mentions.ja.md](mentions.ja.md) を参照してください.

Closed decisions about removing mentions that do not exist on Bluesky. How the removal works is in the `background.js` and `lib.js` sections of `AGENTS.md`.

## The words of X's "via @name" are removed by a table of X's forms, on X's share page only

- **Decision** (2026-11-28): the words around a removed mention are removed only when all of these hold. The post is the one X's share page filled in (the first compose post). The mention is the account that page names: the `via` of the earlier X web client's address, or the account of the phrase at the end of the text the new client filled in, whose words the post must end with as they are. The text ends with one of the forms in `VIA_ATTRIBUTION_FORMS`, X's translations of that phrase in its web clients, right after a URL or a hashtag, where X puts it; a URL and a hashtag are what the extension itself links as such (`parseFacets`), so `##` or `HTTPS://…` before the form keeps the words. Any other mention loses only the mention. A share link without a link to share keeps the words. A text the new client filled in that the sharing site itself ended with a form right after a link loses those words too.
- **Reason**: X writes the phrase in the language of its display, and the forms differ by language and between X's web clients (Japanese is `@YouTubeより` in the earlier client and `@YouTubeさん経由` in the new one). Matching whole forms only means that when X changes a form, the words are left in and nothing the user wrote is removed. Some forms are also ordinary words: Vietnamese `qua` (`via @name`) ends `hôm qua` ("yesterday"), so a post that ends `hôm qua @name` would lose it; the share page's account tells X's phrase from words the user wrote.
- **Rejected**:
  - Matching the forms on any post: it removed the words the user wrote, such as `qua` in `Ảnh chụp hôm qua @desk` and `via` in `Contact us via @desk` (Codex review of [#107](https://github.com/semnil/x-to-bsky/pull/107)).
  - Removing the words between the last URL and a removed mention at the end of the text, in any language: it would also remove words the user wrote there, such as `lol` in `https://… lol @ghost`.
  - Removing ` via` only: the forms of the other languages, such as Japanese, would be left in.
