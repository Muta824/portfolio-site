import { fingerprint, NOTION_VERSION, object, publishedRows, requireSourceId } from './articles.ts'

export interface BuildEnv {
  PUBLISHED_REVISION: string
  NOTION_DATA_SOURCE_ID?: string
  NOTION_TOKEN?: string
  DEPLOY_HOOK_URL?: string
}

// Never log the URL (it authorizes a build), request headers or response bodies.
async function request(url: string, service: string, init: RequestInit = {}) {
  try {
    const response = await fetch(url, {
      ...init,
      method: init.method ?? 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    if (response.ok) return object(await response.json())
  } catch {
    // Transport errors may include the full request URL.
  }
  throw new Error(service + ' の呼び出しに失敗しました。')
}

// An edit to the body can share a timestamp with the last published edit.
export async function rebuildIfChanged(env: BuildEnv, editedPages: Set<string>) {
  const hook = env.DEPLOY_HOOK_URL
  if (!hook || !env.NOTION_TOKEN || !/^[a-f0-9]{64}$/.test(env.PUBLISHED_REVISION))
    throw new Error('記事の自動更新に必要な設定がありません。')
  if (
    !/^https:\/\/api\.cloudflare\.com\/client\/v4\/workers\/builds\/deploy_hooks\/[a-zA-Z0-9_-]+$/.test(
      hook,
    )
  )
    throw new Error('Deploy Hook の URL を確認してください。')

  const rows = await publishedRows(
    (path, payload) =>
      request('https://api.notion.com/v1' + path, 'Notion', {
        method: payload ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + env.NOTION_TOKEN,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      }),
    requireSourceId(env.NOTION_DATA_SOURCE_ID),
  )
  // Only a successful deployment advances the revision.
  if (
    fingerprint(rows) === env.PUBLISHED_REVISION &&
    !rows.some((page) => editedPages.has(page.id))
  )
    return
  const result = await request(hook, 'Deploy Hook')
  if (result.success !== true) throw new Error('Cloudflare が再ビルドを受け付けませんでした。')
}
