# Portfolio Site

[muta824.dev](https://muta824.dev/)

研究メモとブログを英語・日本語で読める個人サイトです。Astro で記事を静的 HTML に変換し、コードのコピーや Mermaid 図に必要な箇所だけ React を読み込みます。

## デモを試す

Node.js 24.13 以上の 24 系と npm を使います。Notion や Cloudflare のアカウントは不要です。

```sh
npm ci
npm run demo
```

ターミナルに表示された URL を開きます。研究メモでは数式とコード、ブログでは図を確認できます。記事の **EN / JA** で同じ記事の翻訳に切り替わります。フォアグラウンドでは Ctrl+C、バックグラウンドで起動した場合は `npx astro preview stop` で終了します。

- プロフィールは [src/lib/profile.ts](src/lib/profile.ts) で管理しています。デモでは[サンプル記事](examples/articles.json)を使用します。
- デモは `dist/` を再生成します。Notion の同期キャッシュは変更しません。

## 記事が届くまで

```mermaid
flowchart LR
  N[Notion] -->|Webhook| W[Worker]
  W -->|署名検証・通知の集約| D[Durable Object]
  D -->|掲載内容に変更あり| B[Workers Builds]
  G[GitHub main] -->|push| B
  N -->|掲載中の記事と画像| B
  B -->|Astro| S[Static Assets]
  S --> R[ブラウザ]
```

本番ではビルド時に記事を取得します。閲覧時に Notion への問い合わせは発生しません。デモでは同じ生成処理にサンプル記事を渡します。

## 開発

`npm run verify` で整形、ESLint、型、テストを確認できます。設定方法は [Notion との同期](docs/notion.md) と [Cloudflare への配信](docs/deployment.md) を参照してください。

| 処理                       | 主なファイル                                                     |
| -------------------------- | ---------------------------------------------------------------- |
| 記事の選択と言語の対応付け | [articles.ts](scripts/articles.ts)                               |
| 数式・コード・図の変換     | [render.ts](src/lib/render.ts)                                   |
| ページ生成と配信前の確認   | [site.ts](scripts/site.ts)                                       |
| Webhook の処理             | [worker.ts](scripts/worker.ts)・[rebuild.ts](scripts/rebuild.ts) |
