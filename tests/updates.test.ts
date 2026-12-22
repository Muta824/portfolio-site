import type { DurableObjectState } from '@cloudflare/workers-types'
import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { NotionUpdates, type Message } from '../scripts/notion-updates.ts'
import { fingerprint } from '../scripts/articles.ts'

// Use real SQLite constraints and drive the one-shot alarm without wall-clock waits.
function inbox(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let alarm: number | null = null
  const storage = {
    sql: {
      exec(sql: string, ...args: SQLInputValue[]) {
        const stmt = db.prepare(sql)
        if (stmt.columns().length) return { toArray: () => stmt.all(...args) }
        return { rowsWritten: stmt.run(...args).changes }
      },
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at
    },
  }
  const updates = new NotionUpdates({ storage } as unknown as DurableObjectState, {
    NOTION_DATA_SOURCE_ID: '00000000-0000-0000-0000-000000000099',
    PUBLISHED_REVISION: fingerprint([]),
    NOTION_TOKEN: 'test',
    DEPLOY_HOOK_URL: 'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/test',
  })
  return {
    db,
    send(message: Message) {
      return updates.fetch(
        new Request('https://updates.internal/', { method: 'POST', body: JSON.stringify(message) }),
      )
    },
    deadline: () => alarm,
    fire() {
      alarm = null
      return updates.alarm()
    },
  }
}

await test('setup expires without a Notion query or a build', async (t) => {
  const box = inbox(t)
  const network = t.mock.method(globalThis, 'fetch', async () => Response.error())
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await box.send({ verification: 'temporary' })
  assert.equal(box.deadline(), now + 600_000)
  assert.equal(box.db.prepare('SELECT token FROM setup').get()?.token, 'temporary')
  t.mock.method(Date, 'now', () => now + 600_000)
  await box.fire()
  assert.equal(box.db.prepare('SELECT token FROM setup').get(), undefined)
  assert.equal(network.mock.callCount(), 0)
})

await test('a burst has one deadline, ignores redeliveries and preserves edits during a failed request', async (t) => {
  const box = inbox(t)
  const first = { id: 'one', editedPage: null }
  await box.send(first)
  const initial = box.deadline()
  assert.ok(initial)
  await box.send({ id: 'two', editedPage: null })
  assert.equal(box.deadline(), initial)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (++calls === 1) return Response.error()
    if (calls === 2) await box.send({ id: 'three', editedPage: null })
    if (init?.method === 'GET')
      return Response.json({
        properties: {
          タイトル: {},
          種類: {},
          テーマ: {},
          状態: {},
          掲載日: {},
          URL名: {},
          言語: {},
        },
      })
    return Response.json({ results: [], has_more: false })
  })
  await assert.rejects(box.fire(), /Notion/)
  await box.fire()
  assert.ok(box.deadline())
  await box.fire()
  await box.send(first)
  assert.equal(box.deadline(), null)
  await box.fire()
  assert.equal(calls, 5)
})
