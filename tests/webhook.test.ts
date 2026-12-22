import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import worker from '../scripts/worker.ts'

const endpoint = 'https://example.org/api/notion/webhook'
const source = randomUUID()
const secret = 'test-webhook-key'

function fixture() {
  let calls = 0
  const env = {
    ASSETS: { fetch: async (_req: Request) => new Response('asset') },
    UPDATES: {
      getByName: (_name: string) => ({
        async fetch(_url: string, _init: RequestInit) {
          calls++
          return new Response(null, { status: 200 })
        },
      }),
    },
    NOTION_TOKEN: 'test-notion-token',
    DEPLOY_HOOK_URL: 'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/mock',
    NOTION_WEBHOOK_SECRET: secret,
    PUBLISHED_REVISION: 'a'.repeat(64),
    NOTION_DATA_SOURCE_ID: source,
  }
  return { env, calls: () => calls }
}

function event(type: string, id: string = randomUUID()) {
  const entity = { type: type.split('.')[0], id }
  return {
    id: randomUUID(),
    type,
    timestamp: new Date().toISOString(),
    entity,
    data: { parent: { type: 'data_source', id: source } },
  }
}

function request(body: string, signedBody: string | null = body, key = secret) {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (signedBody !== null) {
    const digest = createHmac('sha256', key).update(signedBody).digest('hex')
    headers.set('X-Notion-Signature', 'sha256=' + digest)
  }
  return new Request(endpoint, { method: 'POST', headers, body })
}

await test('signed page events use the original UTF-8 bytes and reach the update handler', async () => {
  const { env, calls } = fixture()
  for (const action of [
    'created',
    'content_updated',
    'properties_updated',
    'moved',
    'deleted',
    'undeleted',
  ]) {
    const body = JSON.stringify({ ...event('page.' + action), workspace_name: '研究メモ' }, null, 2)
    assert.ok((await worker.fetch(request(body), env)).ok, action)
  }
  assert.equal(calls(), 6)
})

await test('only the configured data source and relevant event types trigger updates', async () => {
  const { env, calls } = fixture()
  const change = 'data_source.content_updated'
  for (const item of [event(change), event('comment.created'), event('page.locked')]) {
    assert.ok((await worker.fetch(request(JSON.stringify(item)), env)).ok)
  }
  assert.equal(calls(), 0)
  assert.ok((await worker.fetch(request(JSON.stringify(event(change, source))), env)).ok)
  assert.equal(calls(), 1)
})

await test('invalid webhook requests cannot trigger updates', async () => {
  const { env, calls } = fixture()
  const item = event('page.content_updated')
  const body = JSON.stringify(item)
  const timestamp = new Date(Date.now() - 72 * 3600_000).toISOString()
  for (const req of [
    new Request(endpoint),
    request(body, null),
    request(body + ' ', body),
    request(JSON.stringify({ ...item, timestamp })),
  ]) {
    assert.ok((await worker.fetch(req, env)).status >= 400)
  }
  assert.equal(calls(), 0)
})

await test('signed setup checks the challenge without trusting it for normal events', async () => {
  const { env, calls } = fixture()
  const setup = { ...env, NOTION_WEBHOOK_SECRET: undefined, NOTION_WEBHOOK_SETUP: 'true' }
  const token = 'secret_' + 'b'.repeat(43)
  const body = JSON.stringify({ verification_token: token })
  assert.equal((await worker.fetch(request(body), setup)).status, 401)
  assert.equal((await worker.fetch(request(body, body, token), env)).status, 401)
  const eventBody = JSON.stringify(event('page.created'))
  assert.equal((await worker.fetch(request(eventBody, eventBody, token), setup)).status, 400)
  assert.equal(calls(), 0)
  const res = await worker.fetch(request(body, body, token), setup)
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '')
  assert.equal(calls(), 1)
})

await test('unsigned verification requires explicit setup and no active signing key', async () => {
  const { env, calls } = fixture()
  const unconfigured = { ...env, NOTION_WEBHOOK_SECRET: undefined }
  const configured = { ...env, NOTION_WEBHOOK_SETUP: 'true' as const }
  const setup = { ...unconfigured, NOTION_WEBHOOK_SETUP: 'true' as const }
  const token = 'secret_' + 'a'.repeat(43)
  const verify = () => request(JSON.stringify({ verification_token: token }), null)
  for (const options of [unconfigured, env, configured]) {
    assert.ok((await worker.fetch(verify(), options)).status >= 400)
  }
  assert.equal(calls(), 0)
  const res = await worker.fetch(verify(), setup)
  assert.ok(res.ok)
  assert.ok(!(await res.text()).includes(token))
  assert.equal(calls(), 1)
})

await test('article requests still serve static assets', async () => {
  const { env, calls } = fixture()
  const res = await worker.fetch(new Request('https://example.org/notes/'), env)
  assert.equal(await res.text(), 'asset')
  assert.equal(calls(), 0)
})

await test('a missing data source stops webhook processing before any update', async () => {
  const { env, calls } = fixture()
  const response = await worker.fetch(request(JSON.stringify(event('page.created'))), {
    ...env,
    NOTION_DATA_SOURCE_ID: undefined,
  })
  assert.equal(response.status, 503)
  assert.equal(calls(), 0)
})
