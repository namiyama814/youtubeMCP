# YouTube MCP

YouTube.js を使って公開動画を検索し、動画情報やコメントを取得する読み取り専用 MCP サーバーです。Cloudflare Workers 上の Hono がルーティングと認証を担当し、Streamable HTTP を提供します。本番 URL は [mcp.namiyama.mobi/youtube](https://mcp.namiyama.mobi/youtube) で、ローカル開発では `/mcp` も使えます。接続には Bearer トークンが必要です。

| ツール | 入力 | 取得できる情報 |
| --- | --- | --- |
| `youtube_video_get` | `video` | 動画の詳細メタデータ、サムネイル、タグ、配信・字幕・画質情報。API キー設定時は公開設定や統計を補完 |
| `youtube_search` | `query`、任意の `channel`、`limit`、検索条件 | 動画検索。詳細フィルターと統計の付加を利用可能 |
| `youtube_channel_get` | `channel`、任意の `lookup` | ID、URL、ハンドル、旧ユーザー名、チャンネル名から1チャンネルを取得 |
| `youtube_playlist_get` | `playlist`、任意の `limit`、`pageToken` | プレイリストと登録順の動画。API キー設定時は作成・追加日時とページトークンを取得 |
| `youtube_post_get` | `post`（ID または URL）、任意の `sort` と `commentLimit` | コミュニティ投稿の本文・添付・コメント。メタデータだけ取得する場合は `commentLimit: 0` |
| `search_videos` | `query`、任意の `limit`（既定10、最大20） | 動画 ID、タイトル、チャンネル、視聴 URL、取得できた場合は再生時間 |
| `get_video_info` | `video` | タイトル、説明、チャンネル、再生時間、視聴 URL、取得できた場合は公開日・再生回数・高評価数 |
| `get_video_comments` | `video`、任意の `sort` と `limit` | 指定件数までのトップレベルコメント |
| `search_video_comments` | `video`、`query`、任意の `sort` と `limit` | 指定動画のコメント本文にキーワードを含む結果 |
| `get_channel_info` | `channel`（チャンネル ID、`@handle`、またはチャンネル URL） | チャンネル名、説明、URL、アイコン。公開されていれば登録者数・動画数 |
| `get_video_transcript` | `video`、任意の `language`、`offset`、`limit` | 時刻付きの字幕、利用可能な言語、次の開始位置 |
| `search_channel_videos` | `channel`、`query`、任意の `limit` | 指定チャンネル内の動画検索結果 |
| `get_channel_videos` | `channel`、任意の `tab`（`videos`、`shorts`、`live`）と `limit` | 指定タブの公開動画一覧。既定は `videos` |
| `search_video_transcript` | `video`、`query`、任意の `language`、`offset`、`limit` | キーワードを含む字幕区間とタイムスタンプ |
| `get_comment_replies` | `video`、親コメントの `commentId`、任意の `limit` | 親コメントへの公開返信 |
| `get_channel_community_posts` | `channel`、任意の `limit` | コミュニティ投稿の本文、投稿時期、URL、添付の種類 |
| `get_trending_videos` | 任意の `region`（既定 `JP`）、`category`、`limit`、`pageToken` | YouTube 公式の地域別 `mostPopular`。API キーが必要 |
| `get_playlist` | `playlist`（ID または URL）、任意の `limit` | プレイリスト情報と並び順どおりの公開動画一覧 |

`video` には動画 ID、YouTube の視聴 URL、`youtu.be` の共有 URL、Shorts URL を指定できます。

コメントは既定で20件、1回で最大200件を指定できます。既定の並び順は `top`（評価順）で、`newest` は新着順です。コメント検索は、大文字・小文字や全角・半角を正規化した上で本文を部分一致で絞ります。最大20ページを読み、指定件数に達するか YouTube のページが尽きるまで進めます。`hasMore` は未確認のページまたは応答から省いた結果が残ることを示します。未確認のページに一致があるかは分かりません。無効化を確認できたコメント欄は `status: "disabled"` を返します。

字幕は `language` に `ja` や `en` などの言語コード、または `availableLanguages` にある表示名を指定できます。省略時は手動字幕を優先します。`limit` は既定100、最大500区間です。`nextOffset` が返った場合は、同じ動画と言語で `offset` に指定すると続きを取得できます。動画に字幕がない場合は `status: "unavailable"`、指定言語がない場合は `status: "language_unavailable"` が返ります。

字幕内検索は字幕区間ごとの部分一致です。取得済みの `get_video_transcript` の結果を `transcript` に渡すと、渡した区間だけを再取得なしで検索できます。字幕はサーバーに保存せず、次の字幕ページを検索する場合は、そのページの結果を渡してください。`nextOffset` が返った場合は、同じ検索語と言語で `offset` に指定します。コメント取得・検索の結果に含まれる `id` を、返信取得の `commentId` に指定できます。

チャンネル内検索、投稿動画一覧、コミュニティ投稿、プレイリスト、返信の `limit` は既定20、最大200です。取得元に続きがある場合は、指定件数に達するまでページを読み進めます（一覧は最大10ページ、返信は最大20バッチ）。`hasMore` は、指定件数で打ち切った結果や未取得ページがある可能性を示します。

## 詳細検索と公開データ

`youtube_search` の詳細条件は `publishedAfter`・`publishedBefore`（RFC 3339）、`regionCode`、`relevanceLanguage`、`videoDuration`（`any`・`short`・`medium`・`long`）、`safeSearch`（`none`・`moderate`・`strict`）、`order`（`relevance`・`date`・`viewCount`・`rating`・`title`・`videoCount`）です。`regionCode` は視聴可能な地域、`relevanceLanguage` はその言語への関連度を YouTube に指定します。`videoCount` は API に渡す並び順で、投稿本数による順位付けはチャンネルに対する条件です。`matchField`（`title`・`description`・`either`）では API の検索結果を部分一致でさらに絞ります。絞り込み後のページが空でも、`nextPageToken` があれば検索を続けられます。

`search_video_transcript` では `match`（`substring` または `word`）、`caseSensitive`、`startMs`・`endMs`、`context`（前後それぞれ最大5区間）を指定できます。字幕取得と検索は区間ごとの動画 URL と、返した区間を結合した `text` を含みます。

`youtube_channel_get` で旧ユーザー名を指定する場合は `lookup: "username"` を使います。チャンネル名では完全一致を探し、同名候補がある場合は検証済みチャンネルを優先します。1件に特定できない場合は、ID またはハンドルを指定してください。

詳細フィルター、検索結果の統計、正確な動画コメントの投稿・更新日時、プレイリストの作成・追加日時、動画のライセンス・2D/3D・子ども向け設定などは `YOUTUBE_DATA_API_KEY` を設定すると取得できます。公開レスポンスにない値は省略します。YouTube.js のコミュニティ投稿・コメントでは「3日前」などの表示時刻を返します。コミュニティ投稿の固定コメント表示やアンケート結果も、YouTube がその項目を返した場合に取得できます。

## ローカル起動

Node.js 24.22 以降の 24.x を推奨します。対応バージョンは `package.json` の `engines` を参照してください。

```sh
npm ci
(umask 077; printf 'MCP_BEARER_TOKEN=%s\n' "$(openssl rand -hex 32)" > .dev.vars)
npm run dev -- --host 127.0.0.1 --port 8787
```

既に `.dev.vars` がある場合は、生成コマンドの代わりに既存のファイルへ `MCP_BEARER_TOKEN` を追加してください。

## Codex から接続

Codex を起動する環境で、Worker と同じトークンを設定します。ローカルでは、上の手順で自分で生成した `.dev.vars` から読み込めます。

```sh
export YOUTUBE_MCP_TOKEN="$(sed -n 's/^MCP_BEARER_TOKEN=//p' .dev.vars)"
```

Codex の `config.toml` に以下を追加します。デプロイ後は `url` と環境変数の値をデプロイ先に合わせて設定してください。

```toml
[mcp_servers.youtube]
url = "http://127.0.0.1:8787/mcp"
bearer_token_env_var = "YOUTUBE_MCP_TOKEN"
```

接続後、「`dQw4w9WgXcQ` のコメントから『rick』を含むものを5件探して」「`@RickAstleyYT` のチャンネル情報を取得して」「`UF8uR6Z6KLc` の英語字幕を取得して」と依頼できます。

## Cloudflare にデプロイ

```sh
npx cf auth login
npm run deploy -- --secrets-file .env.production.local
```

実行前に、Git の対象外になっている `.env.production.local` に本番用の `MCP_BEARER_TOKEN` を追加します。複数のアカウントを利用している場合は、`cloudflare.config.ts` のトップレベルにデプロイ先の `accountId` を設定します。デプロイ後は `https://mcp.namiyama.mobi/youtube` に接続します。

YouTube.js は YouTube の内部 API を使用します。YouTube 側の仕様変更や送信元による制限で取得できない場合があります。デプロイ先でも各ツールを実行し、実データが返ることを確認してください。

## ChatGPT のカスタムアプリから接続

GitHub OAuth App のホームページ URL は `https://mcp.namiyama.mobi/youtube`、Authorization callback URL は **`https://mcp.namiyama.mobi/youtube/oauth/github/callback`** を指定します。GitHub から取得した値を、Git 管理外のデプロイ用シークレットファイルに `GITHUB_OAUTH_CLIENT_ID` と `GITHUB_OAUTH_CLIENT_SECRET` として保存します。

YouTube Data API キーも利用する本番環境では `npm run deploy -- --mode charts-github --secrets-file .env.production.local` を使います。GitHub OAuth だけを有効にする場合は `github` モードを指定します。Cloudflare KV に OAuth のクライアント、認可、トークンを保存します。GitHub のアクセストークンは、接続を許可された GitHub アカウント（`namiyama814`）の確認に使用します。

ChatGPT で MCP サーバー URL に `https://mcp.namiyama.mobi/youtube`、認証方式に OAuth を指定します。認可・トークン発行・クライアント登録は `/youtube/oauth/` 配下、OAuth 検出 URL は `/.well-known/oauth-protected-resource/youtube` と `/.well-known/oauth-authorization-server/youtube` です。既存の Codex 接続は Bearer トークンを引き続き利用できます。

## YouTube Data API を有効にする

`get_trending_videos` は [YouTube Data API v3 の `mostPopular`](https://developers.google.com/youtube/data/guides/implementation/videos?hl=en) を使用します。音楽・映画・ゲームなどの地域別チャートです。Google Cloud で YouTube Data API v3 を有効にし、発行したキーを Worker シークレット `YOUTUBE_DATA_API_KEY` に設定します。基本機能は YouTube.js で動作し、一部ツールが API キーを使って詳細項目を追加します。

- ローカルでは `.dev.vars.charts` に `MCP_BEARER_TOKEN` と `YOUTUBE_DATA_API_KEY` を設定し、`npm run dev -- --mode charts --host 127.0.0.1 --port 8787` で起動します。
- デプロイ時は `.env.production.local` に両方の値を設定し、`npm run deploy -- --mode charts --secrets-file .env.production.local` を実行します。
- チャートを続けて取得するには、同じ地域とカテゴリで `nextPageToken` を `pageToken` に指定します。1回で最大50件です。

## 検証

```sh
npm test
npm run typecheck
npm run build
```
