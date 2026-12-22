# Cloudflare Workers への配信

リポジトリを作成しただけではデプロイされません。プロフィールと[Notion の掲載対象](notion.md)を確認してから設定します。

## ビルド

1. `wrangler.jsonc` の `name` は `portfolio-site` です。別の Worker に配信する場合は、対象の Worker 名に変更します。
2. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) で本番ブランチを `main` にして Preview Builds を無効にします。
3. 次の値をビルド環境に設定します。デプロイコマンドの実行でサイトが配信されます。

| 項目            | 値                                             |
| --------------- | ---------------------------------------------- |
| Build command   | `npm run verify`                               |
| Deploy command  | `npm run workers:deploy`                       |
| Build secret    | `NOTION_TOKEN`                                 |
| Build variables | `NOTION_DATA_SOURCE_ID`、`DEPLOY_ENABLED=true` |

デプロイ時にスクリプトがデータソース ID と記事一覧のハッシュを Worker に渡します。ローカルで配信形式を確認する場合は、同期済みの状態でシェルに `NOTION_DATA_SOURCE_ID` を設定して `npm run workers:check` を実行します。これは Wrangler の dry-run です。

Git 接続を変更した場合は、最初の push 前に上の設定を再確認します。特に Worker 実行時とビルド時の Secret は別々に管理されます。ビルド側の `NOTION_TOKEN` が空なら、読み取り用トークンを Secret として再登録してください。

### 自動デプロイの確認

`main` への push 後、GitHub のコミットに付く Cloudflare のチェックからビルドを開きます。対象のコミットと本番で配信中のバージョンを照合し、英語版と日本語版の両方で記事を確認します。チェックが付かない場合は、GitHub App の許可対象と Worker の Git 接続先が同じリポジトリかを確認してください。

## 記事変更時の自動更新

1. `main` 用の [Deploy Hook](https://developers.cloudflare.com/workers/ci-cd/builds/deploy-hooks/) を作成します。実行時の Secret として `NOTION_TOKEN` と `DEPLOY_HOOK_URL` を登録します。フックの URL をログや Git に残さないでください。
2. 初回のみ実行時変数 `NOTION_WEBHOOK_SETUP=true` を設定し、[Notion Webhook](https://developers.notion.com/reference/webhooks) の送信先を `https://<host>/api/notion/webhook` にします。対象は `page.created`、`page.content_updated`、`page.properties_updated`、`page.moved`、`page.deleted`、`page.undeleted`、`data_source.content_updated` です。
3. Durable Objects の Data Studio で `NotionUpdates` のオブジェクト `articles` を開き、`setup` テーブルの `token` を Notion の Verify に入力します。確認に成功した値だけを実行時 Secret の `NOTION_WEBHOOK_SECRET` に設定し、`NOTION_WEBHOOK_SETUP` を削除します。
4. 掲載中の記事を編集し、ビルド履歴と配信結果を確認します。フック受理後にビルドが失敗した場合は前回の配信が残ります。
