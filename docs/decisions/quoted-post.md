# Quoted post decisions

> 日本語版は [quoted-post.ja.md](quoted-post.ja.md) を参照してください.

Closed decisions about how the extension finds the post a quote quotes. Where it looks now is in the "Quoted post" bullet of `AGENTS.md`.

## The address of the new X web client's quote dialog is not read

- **Decision** (2026-11-29): `extractQuoteUrl()` does not take the quoted post from `quote_tweet_id` in the address of the new X web client's quote dialog (`/compose/post?quote_tweet_id=<post id>`) ([#117](https://github.com/semnil/x-to-bsky/pull/117)).
- **Reason**: when the quoted post has one photo or video, "Collapse" on the quote card turns the quote into that post's media, and X then posts no quote, while `quote_tweet_id` stays in the address. Read from the address alone, the extension would send a link to a post the user no longer quotes. The only marker of the two states read from the client's scripts is the toggle's label, which X translates into the display language.
- **Rejected**: for a compose in a dialog on `/compose/post`, sending `https://x.com/i/status/<id>` from `quote_tweet_id`, the form X itself posts a quote with as `attachment_url`. It was part of #117 and was taken out after review.
- **What would reopen it**: the new client's compose markup with the quote attached and after "Collapse", showing a marker that differs between the two and does not depend on the display language.
