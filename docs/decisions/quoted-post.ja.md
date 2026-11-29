# 引用元のポストの決定

> For the English version, see [quoted-post.md](quoted-post.md).

拡張が引用元のポストをどこから見つけるかについて閉じた判断。今どこから見つけるかは `AGENTS.md` の「Quoted post」にある。

## 新しい X の Web クライアントの引用画面のアドレスは読まない

- **決定** (2026-11-29): `extractQuoteUrl()` は、新しい X の Web クライアントの引用画面のアドレス (`/compose/post?quote_tweet_id=<ポストの ID>`) にある `quote_tweet_id` から引用元のポストを取らない ([#117](https://github.com/semnil/x-to-bsky/pull/117))。
- **理由**: 引用元のポストに写真か動画が 1 つあるとき、引用カードの「Collapse」で引用がそのポストの写真や動画に替わり、X は引用として投稿しない。それでもアドレスには `quote_tweet_id` が残る。アドレスだけから読むと、利用者がもう引用していないポストへのリンクを送ってしまう。2 つの状態を見分ける目印は、クライアントのスクリプトから読めた範囲では切り替えボタンの名前だけで、X はこれを表示する言語に訳す。
- **却下した案**: `/compose/post` のダイアログの中の投稿欄で、`quote_tweet_id` から `https://x.com/i/status/<ID>` を送る。X 自身が引用を投稿するときに `attachment_url` として送る形。#117 に入れたが、レビューの後に外した。
- **見直す条件**: 新しいクライアントの投稿欄の HTML を、引用のままのときと「Collapse」の後の 2 つ見て、2 つで違い、表示する言語によらない目印が見つかったとき。
