import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fingerprint } from '../scripts/articles.ts'
import { requireProduction } from '../scripts/cloudflare.ts'
import { rebuildIfChanged } from '../scripts/rebuild.ts'
import type { Row } from '../src/lib/types.ts'

const post: Row = {
  lang: 'ja',
  id: '00000000-0000-0000-0000-000000000001',
  articleId: '00000000-0000-0000-0000-000000000003',
  kind: 'blog',
  topic: '未分類',
  title: 'テスト',
  slug: 'example',
  date: '2026-01-01',
  edited: '2026-01-01T00:00:00Z',
}
const env = {
  NOTION_DATA_SOURCE_ID: '00000000-0000-0000-0000-000000000099',
  PUBLISHED_REVISION: fingerprint([post]),
  NOTION_TOKEN: 'test-notion-secret',
  DEPLOY_HOOK_URL:
    'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/00000000-0000-0000-0000-000000000000',
}

function page(state = '掲載中') {
  return {
    id: post.id,
    created_time: post.edited,
    last_edited_time: post.edited,
    properties: {
      タイトル: { title: [{ plain_text: post.title }] },
      状態: { select: { name: state } },
      種類: { select: null },
      テーマ: { select: null },
      掲載日: { date: null },
      URL管理: { checkbox: false },
    },
  }
}

function article(slug = post.slug, ja = post.id, id = post.articleId) {
  return {
    ...page(),
    id,
    properties: {
      ...page().properties,
      タイトル: { title: [{ plain_text: slug }] },
      URL管理: { checkbox: true },
      日本語版: { relation: [{ id: ja }] },
      英語版: { relation: [] },
    },
  }
}

function mockFetch(t: TestContext, ...responses: Response[]) {
  const calls: Request[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init))
    const response = responses.shift()
    assert.ok(response, 'Unexpected request')
    return response
  })
  return calls
}

const schema = () =>
  Response.json({
    properties: {
      タイトル: {},
      種類: {},
      テーマ: {},
      状態: {},
      掲載日: {},
      URL管理: {},
      日本語版: {},
      英語版: {},
    },
  })
const list = (results: unknown[]) =>
  Response.json({ results: [article(), ...results], has_more: false })
const accepted = () => Response.json({ success: true, result: { branch: 'main' } })

await test('an unchanged listing ignores drafts and checks all pages without a build', async (t) => {
  const calls = mockFetch(
    t,
    schema(),
    Response.json({ results: [page('下書き')], has_more: true, next_cursor: 'next' }),
    list([page()]),
  )
  await rebuildIfChanged(env, new Set())
  assert.equal(calls.length, 3)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].redirect, 'manual')
  assert.equal(calls[1].method, 'POST')
  for (const req of calls) {
    assert.equal(new URL(req.url).origin, 'https://api.notion.com')
    assert.equal(req.headers.get('Authorization'), 'Bearer ' + env.NOTION_TOKEN)
  }
  assert.match(await calls[2].text(), /"start_cursor"\s*:\s*"next"/)
})

const added = { ...page(), id: '00000000-0000-0000-0000-000000000002' }
const edited = { ...page(), last_edited_time: '2026-01-02T00:00:00Z' }
for (const [change, results] of Object.entries({
  addition: [page(), added, article('second', added.id, '00000000-0000-0000-0000-000000000004')],
  edit: [edited],
  withdrawal: [page('下書き')],
  deletion: [],
})) {
  await test(`a post ${change} triggers one build without forwarding credentials`, async (t) => {
    const calls = mockFetch(t, schema(), list(results), accepted())
    await rebuildIfChanged(env, new Set())
    assert.equal(calls.length, 3)
    const hook = calls[2]
    assert.equal(hook.url, env.DEPLOY_HOOK_URL)
    assert.equal(hook.method, 'POST')
    assert.equal(hook.headers.has('Authorization'), false)
    assert.ok(!(await hook.text()).includes(env.NOTION_TOKEN))
  })
}

await test('publishing EN alongside an existing Japanese slug triggers one build', async (t) => {
  const ja = { ...post, articleId: undefined, kind: 'notes', slug: 'step-size' } as const
  const en = { ...ja, id: added.id, lang: 'en', title: 'Learning rate' } as const
  const editions = [ja, en].map((row) => ({
    ...page(),
    id: row.id,
    properties: {
      タイトル: { title: [{ plain_text: row.title }] },
      種類: { select: { name: '研究メモ' } },
      テーマ: { select: null },
      状態: { select: { name: '掲載中' } },
      掲載日: { date: null },
      URL名: { rich_text: [{ plain_text: row.slug }] },
      言語: { select: row.lang === 'en' ? { name: 'EN' } : null },
    },
  }))
  const columns = () => Response.json({ properties: editions[0].properties })
  const listing = () => Response.json({ results: editions, has_more: false })
  const calls = mockFetch(t, columns(), listing(), accepted(), columns(), listing())
  await rebuildIfChanged({ ...env, PUBLISHED_REVISION: fingerprint([ja]) }, new Set())
  await rebuildIfChanged({ ...env, PUBLISHED_REVISION: fingerprint([ja, en]) }, new Set())
  assert.equal(calls.filter((req) => req.url === env.DEPLOY_HOOK_URL).length, 1)
})

await test('changing only the shared URL triggers a rebuild', async (t) => {
  const calls = mockFetch(
    t,
    schema(),
    Response.json({ results: [article('renamed'), page()], has_more: false }),
    accepted(),
  )
  await rebuildIfChanged(env, new Set())
  assert.equal(calls[2].url, env.DEPLOY_HOOK_URL)
})

await test('an incomplete Notion response cannot withdraw all posts', async (t) => {
  const calls = mockFetch(
    t,
    schema(),
    Response.json({ results: [], has_more: true, next_cursor: null }),
  )
  await assert.rejects(rebuildIfChanged(env, new Set()))
  assert.equal(calls.length, 2)
})

await test('a failed hook can retry the same event without leaking its URL', async (t) => {
  const failure = new Response(env.DEPLOY_HOOK_URL, { status: 503 })
  const calls = mockFetch(
    t,
    schema(),
    list([edited]),
    failure,
    schema(),
    list([edited]),
    accepted(),
  )
  await assert.rejects(
    rebuildIfChanged(env, new Set()),
    (error) => !String(error).includes(env.DEPLOY_HOOK_URL),
  )
  await rebuildIfChanged(env, new Set())
  assert.equal(calls.filter((req) => req.url === env.DEPLOY_HOOK_URL).length, 2)
})

await test('only main on Workers Builds can publish after opt-in', () => {
  const enabled = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', DEPLOY_ENABLED: 'true' }
  assert.doesNotThrow(() => requireProduction(enabled))
  for (const env of [
    {},
    { ...enabled, WORKERS_CI: '' },
    { ...enabled, WORKERS_CI_BRANCH: 'preview' },
    { ...enabled, DEPLOY_ENABLED: 'false' },
    { ...enabled, DEPLOY_ENABLED: undefined },
  ])
    assert.throws(() => requireProduction(env), /Workers Builds/)
})

await test('missing secrets or an unexpected hook origin stop before any request', async (t) => {
  const calls = mockFetch(t)
  for (const options of [
    { NOTION_DATA_SOURCE_ID: undefined },
    { NOTION_TOKEN: '' },
    { DEPLOY_HOOK_URL: 'https://example.org/' },
  ]) {
    await assert.rejects(rebuildIfChanged({ ...env, ...options }, new Set()))
  }
  assert.equal(calls.length, 0)
})

await test('an edit within the same timestamp only rebuilds a published page', async (t) => {
  const calls = mockFetch(t, schema(), list([page()]), schema(), list([page()]), accepted())
  await rebuildIfChanged(env, new Set([added.id]))
  assert.equal(calls.length, 2)
  await rebuildIfChanged(env, new Set([post.id]))
  assert.equal(calls[4].url, env.DEPLOY_HOOK_URL)
})

await test('a redirect from Notion stops without forwarding the token or triggering a build', async (t) => {
  const calls = mockFetch(t, Response.redirect('https://example.org/'))
  await assert.rejects(rebuildIfChanged(env, new Set()), /Notion/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].redirect, 'manual')
})
