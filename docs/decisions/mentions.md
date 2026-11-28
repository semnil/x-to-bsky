# Mention decisions

> 日本語版は [mentions.ja.md](mentions.ja.md) を参照してください.

Closed decisions about removing mentions that do not exist on Bluesky. How the removal works is in the `background.js` and `lib.js` sections of `AGENTS.md`.

## The words of X's "via @name" are removed by a table of X's forms

- **Decision** (2026-11-28): when the removed mention is the name in the "via @name" X adds at the end of a shared post, the words around it are removed only where the text ends with one of the forms in `VIA_ATTRIBUTION_FORMS`, X's translations of that phrase in its web clients. A mention in any other form loses only the mention.
- **Reason**: X writes the phrase in the language of its display, and the forms differ by language and between X's web clients (Japanese is `@YouTubeより` in the earlier client and `@YouTubeさん経由` in the new one). Matching whole forms only means that when X changes a form, the words are left in and nothing the user wrote is removed.
- **Rejected**:
  - Removing the words between the last URL and a removed mention at the end of the text, in any language: it would also remove words the user wrote there, such as `lol` in `https://… lol @ghost`.
  - Removing ` via` only: the forms of the other languages, such as Japanese, would be left in.
