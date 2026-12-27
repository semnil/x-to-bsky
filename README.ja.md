# X to Bluesky Crossposter

> For the English version, see [README.md](README.md).

X (Twitter) の投稿ボタンをフックし、同じテキスト・画像を Bluesky に同時投稿する Chrome 拡張 (Manifest V3)。

## 特徴

- **テキスト同時投稿**: x.com で投稿すると Bluesky にも自動投稿
- **画像対応**: 添付画像 (最大 4 枚) を Bluesky にも同時アップロード
- **スレッド対応**: X のスレッド投稿を Bluesky の reply chain として再現
- **300 文字超の自動分割**: Bluesky の 300 grapheme 制限を超える場合、自動でスレッド化。長い URL は省略して表示 (リンク先は元の URL のまま)
- **リッチテキスト**: URL, メンション (@handle → DID 解決), ハッシュタグを自動検出
- **リンクカード**: URL を含むポストにサムネイル付きリンクカードを自動添付 (OGP メタデータから生成)
- **日本語/英語**: ブラウザー言語設定で自動切替
- **DOM セレクター設定**: X の DOM 変更時にセレクターを手動更新可能
- **外部依存ゼロ**: npm パッケージ・CDN なし。全コード自作

## セットアップ

### 1. 拡張をインストール

[Chrome Web Store](https://chromewebstore.google.com/detail/x-to-bluesky-crossposter/mbbbnhfamflofopokhphhkinpggkogke) からインストール

> **開発版を使う場合**: `chrome://extensions` → デベロッパーモード ON → 「パッケージ化されていない拡張機能を読み込む」でこのリポジトリのフォルダーを指定

### 2. Bluesky App Password を発行

1. [bsky.app](https://bsky.app) にログイン
2. **設定** → **プライバシーとセキュリティ** → **アプリパスワード**
   (EN: Settings → Privacy and security → App passwords)
3. 新しい App Password を作成してコピー

### 3. 認証情報を設定

1. 拡張アイコン右クリック →「オプション」(または拡張ポップアップから「設定を開く」)
2. Bluesky ハンドルと App Password を入力
3. 「接続テスト」で確認 → 「保存」

Chrome の同期がオンのとき、投稿オプション・リンクカードのオプション・セレクターは同じアカウントでログインしている他の Chrome にも反映される。ハンドルと App Password は反映されないため Chrome ごとに入力し、Chrome ごとに別の Bluesky アカウントを使える。

### 4. 使う

- x.com で通常通り投稿 → Bluesky にも同時投稿される
- ポップアップのトグルで ON/OFF 切り替え可能
- 投稿ボタンに蝶のバッジが表示される (ON 時)

## 仕組み

```
[x.com compose area] → content.js (capture phase click)
  → テキスト・画像・スレッドを同期抽出
  → chrome.runtime.sendMessage → background.js
  → AT Protocol (bsky.social) → createRecord
  → content.js → トースト通知
```

- `content.js` は、クリックが対象の要素に届く前の段階 (キャプチャーフェーズ) で、x.com 上のクリックを検出する。投稿ボタンが押されると、その場で本文と画像を読み取る。
- `background.js` は AT Protocol を使って Bluesky で認証し、投稿する。本文のどの範囲が URL、メンション、ハッシュタグかを示す情報 (facets) を付ける。

## ビルド

```bash
chmod +x build.sh
./build.sh
# → x-to-bsky-v${VERSION}.zip が生成される (VERSION は manifest.json から取得)
```

## ファイル構成

```
x-to-bsky/
├── manifest.json        # Manifest V3 設定
├── background.js        # Service worker (Bluesky API)
├── shared.js            # 共有定数 (DOM セレクター)
├── settings.js          # 設定の保存先
├── content.js           # x.com コンテンツスクリプト
├── content.css          # トースト・バッジスタイル
├── popup.html/js        # ツールバーポップアップ (トグル)
├── options.html/js      # 設定画面 (認証・セレクター)
├── icons/               # 拡張アイコン
├── build.sh             # zip パッケージング
└── README.md
```

## セキュリティ

- ハンドルと App Password はこのパソコンの `chrome.storage.local` に保存。この拡張のみアクセス可能
- その他の設定は `chrome.storage.sync` に保存。Chrome の同期がオンのとき、Chrome はこれらを Google の同期サービスへ送り、同じアカウントでログインしている他の Chrome と共有する
- この拡張の通信先は `bsky.social` のみ (リンクカード有効時は対象 URL の OGP メタデータ・サムネイルも取得)
- App Password は Bluesky の設定からいつでも無効化可能
- ソースコードは全ファイル公開。第三者依存なし

## 既知の制限

- **画像キャプチャ**: canvas 経由のため、cross-origin 画像は取得失敗する場合がある
- **動画非対応**: 動画の同時投稿は未対応
- **スレッド**: 「+」ボタンで複数ポストを一度に作成した場合のみ対応。既存ポストへの返信によるスレッド追加は未対応
- **引用 RT**: デフォルトではコメントテキストのみ。設定で有効化すると引用元の X リンクを追加可能
- **編集**: `x.com/compose/post?edit_tweet_id=…` で行った既存ポストの編集は Bluesky に送らない (Bluesky のポストは編集できないため)
- **予約投稿**: X で予約したポストは Bluesky に送らない。予約した時点でも、X が投稿する時点でも送られない
- **リプライ**: 既存ポストへの返信はデフォルトでクロスポストされない。設定で「リプライを Bluesky にポストする」を有効化すると、返信テキストも新規ポストとしてクロスポストされる
- **リンクカード**: 画像付き投稿では画像が優先される (両方の embed は共存不可)。OGP 非対応サイトはページのタイトルと説明文を代わりに使い、タイトルも無ければタイトルなしのカードになる。設定画面で有効化時にウェブアクセス権限が付与される (その Chrome で無効化すると自動解除)。設定は同期され、権限は Chrome ごとに確認する。権限の無い Chrome ではリンクカードを作らず、そこで有効化するまで設定画面では OFF と表示する。URL に localhost やプライベート IP アドレスなどのローカルのアドレスが書かれたページ・サムネイル画像は取得しない。Chrome が拡張機能からの読み取りを許さない Chrome ウェブストア (`chromewebstore.google.com` / `chrome.google.com`) のページ・画像も取得しない。別の URL へ転送 (リダイレクト) するページ・画像にはタイトル・説明・サムネイルが付かない
- **RT (リポスト)**: テキスト入力を伴わないため作用しない（意図通り）
- **メンション**: Bluesky 上に存在するハンドルのみ DID 解決される。設定で「存在しないメンションを削除する」を有効化すると、それ以外の `@handle` を本文から取り除いて投稿する。ほかのサイトから開いた X の共有画面で書いた投稿で、取り除くメンションが、その末尾の共有したリンクやハッシュタグのすぐ後ろに X が付けるアカウント (YouTube から共有したときの `via @YouTube`。X の表示言語で書かれ、日本語では `@YouTubeより` など) のときは、X が一緒に付ける語も取り除く。それ以外のメンションの前後の語と、共有画面から開いていない投稿に書いた同じ語は残す。確認できなかったハンドル (通信エラー・サービスのエラー) は残す。投稿する本文が残らない場合は、メッセージを出して投稿を失敗にする

## 免責事項

この拡張機能は個人利用を目的としたオープンソースプロジェクトです。以下の点にご注意ください。

- **X (Twitter)**: X の利用規約は自動的手段によるサービスへのアクセスやコンテンツの再配布を広く制限しています。本拡張は DOM を読み取りクロスポストを行うため、利用規約上のグレーゾーンに該当する可能性があります。
- **Bluesky**: 現在 App Password による認証を使用していますが、Bluesky は OAuth への移行を推奨しています。将来的に App Password が制限される可能性があります。
- **リンクカード**: リンクカード生成時に対象サイトの OGP メタデータおよびサムネイル画像を取得し Bluesky にアップロードします。サムネイル画像の再ホスティングは各サイトの利用規約に抵触する可能性があります。設定でサムネイルを付けない (タイトルのみ) ようにできます。

本拡張の使用は自己責任で行ってください。各プラットフォームの利用規約を確認し、リスクを理解した上でご利用ください。
