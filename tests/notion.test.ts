import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import timers from 'node:timers/promises'
import { Notion, NotionError } from '../scripts/notion.ts'

const DB = '00000000-0000-0000-0000-000000000001'
const PAGE = '00000000-0000-0000-0000-000000000002'
const TOKEN = 'test-secret'
const SIGNED = 'https://example.org/abc.png?signature=private%2Ftoken'
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const client = new Notion(TOKEN, DB)

function reply(value: unknown, statusCode = 200, headers: Record<string, string> = {}) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  return Object.assign(Readable.from([bytes]), { statusCode, headers })
}

// Exercise HTTPS options and stream bounds without a token, DNS traffic or an open port.
function fake(t: TestContext, ...responses: ReturnType<typeof reply>[]) {
  const calls: { options: https.RequestOptions; body?: string }[] = []
  t.mock.method(
    https,
    'request',
    (options: https.RequestOptions, respond: (response: Readable) => void) => {
      const req = new EventEmitter()
      return Object.assign(req, {
        end(body?: string) {
          calls.push({ options, body })
          const response = responses.shift()
          if (response) respond(response)
          else req.emit('error', new Error(TOKEN + SIGNED))
        },
      })
    },
  )
  const dnsLookup = t.mock.method(dns, 'lookup', async () => [
    { address: '93.184.216.34', family: 4 },
  ])
  return { calls, dnsLookup }
}

function schema(...fields: string[]) {
  const names = [
    'タイトル',
    '種類',
    'テーマ',
    '状態',
    '掲載日',
    ...(fields.length ? fields : ['URL管理', '日本語版', '英語版']),
  ]
  return reply({ properties: Object.fromEntries(names.map((name) => [name, {}])) })
}

function row(state = '掲載中') {
  return {
    id: PAGE,
    created_time: '2026-12-20T15:01:00.000Z',
    last_edited_time: '2026-12-21T00:00:00Z',
    properties: {
      タイトル: { title: [{ plain_text: 'テス' }, { plain_text: 'ト' }] },
      状態: { select: { name: state } },
      種類: { select: null },
      テーマ: { select: null },
      掲載日: { date: null },
      URL管理: { checkbox: false },
    },
  }
}

const ARTICLE = '00000000-0000-0000-0000-000000000003'
const EN = '00000000-0000-0000-0000-000000000004'
function article(slug = 'example', ja = [PAGE], en: string[] = []) {
  return {
    ...row(),
    id: ARTICLE,
    properties: {
      ...row().properties,
      タイトル: { title: [{ plain_text: slug }] },
      URL管理: { checkbox: true },
      日本語版: { relation: ja.map((id) => ({ id })) },
      英語版: { relation: en.map((id) => ({ id })) },
    },
  }
}

await test('IDs may be compact or dashed but not partially formatted', async (t) => {
  const { calls } = fake(t, reply({ markdown: '本文' }))
  await assert.rejects(client.markdown(PAGE.replace('-', '')), NotionError)
  await client.markdown(PAGE.replaceAll('-', ''))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.path, `/v1/pages/${PAGE}/markdown?markdown_version=v2`)
})

await test('query requests all fields, paginates, excludes drafts and uses JST', async (t) => {
  const { calls } = fake(
    t,
    schema(),
    reply({
      results: [article(), row('下書き'), { ...row(), in_trash: true }],
      has_more: true,
      next_cursor: 'next',
    }),
    reply({ results: [row()], has_more: false }),
  )
  assert.deepEqual(await client.listPosts(), [
    {
      lang: 'ja',
      id: PAGE,
      articleId: ARTICLE,
      kind: 'blog',
      date: '2026-12-21',
      topic: '未分類',
      title: 'テスト',
      slug: 'example',
      edited: row().last_edited_time,
    },
  ])
  assert.equal(calls[0].options.path, '/v1/data_sources/' + DB)
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].body, undefined)
  const { options, body } = calls[1]
  assert.equal(options.hostname, 'api.notion.com')
  assert.equal(options.method, 'POST')
  assert.deepEqual(options.headers, {
    Authorization: 'Bearer ' + TOKEN,
    'Notion-Version': '2026-12-01',
    'Content-Type': 'application/json',
  })
  const path = new URL(options.path!, 'https://api.notion.com')
  assert.equal(path.pathname, '/v1/data_sources/' + DB + '/query')
  assert.deepEqual(path.searchParams.getAll('filter_properties'), [
    'タイトル',
    '種類',
    'テーマ',
    '状態',
    '掲載日',
    'URL管理',
    '日本語版',
    '英語版',
  ])
  assert.deepEqual(JSON.parse(body!), {
    filter: {
      or: [
        { property: 'URL管理', checkbox: { equals: true } },
        { property: '状態', select: { equals: '掲載中' } },
      ],
    },
    page_size: 100,
  })
  assert.equal((JSON.parse(calls[2].body!) as { start_cursor: string }).start_cursor, 'next')
})

await test('existing pages stay readable until migration, but partial schemas fail safely', async (t) => {
  const legacy = (id: string, lang: string | null) => ({
    ...row(),
    id,
    properties: {
      ...row().properties,
      URL名: { rich_text: [{ plain_text: 'example' }] },
      言語: { select: lang ? { name: lang } : null },
    },
  })
  const { calls } = fake(
    t,
    schema('URL名', '言語'),
    reply({ results: [legacy(PAGE, null), legacy(EN, 'EN')], has_more: false }),
    schema('URL名', '言語', 'URL管理', '日本語版'),
  )
  const rows = await client.listPosts()
  assert.deepEqual(
    rows.map((r) => [r.slug, r.lang, r.articleId]),
    [
      ['example', 'ja', undefined],
      ['example', 'en', undefined],
    ],
  )
  assert.deepEqual(JSON.parse(calls[1].body!), {
    filter: { property: '状態', select: { equals: '掲載中' } },
    page_size: 100,
  })
  await assert.rejects(client.listPosts(), /列名/)
  assert.equal(calls.length, 3)
})

await test('one URL supplies the shared fields of two independently published editions', async (t) => {
  const note = article('step-size', [PAGE], [EN])
  const parent = {
    ...note,
    properties: {
      ...note.properties,
      種類: { select: { name: '研究メモ' } },
      テーマ: { select: { name: '最適化' } },
      掲載日: { date: { start: '2026-12-04' } },
    },
  }
  const translation = {
    ...row(),
    id: EN,
    properties: { ...row().properties, タイトル: { title: [{ plain_text: 'Step size' }] } },
  }
  fake(
    t,
    schema(),
    reply({ results: [translation, row(), parent], has_more: false }),
    schema(),
    reply({ results: [parent, row(), { ...row('下書き'), id: EN }], has_more: false }),
    schema(),
    reply({ results: [parent, translation], has_more: false }),
    schema(),
    reply({ results: [row(), translation], has_more: false }),
  )
  const common = {
    articleId: ARTICLE,
    kind: 'notes',
    date: '2026-12-04',
    topic: '最適化',
    slug: 'step-size',
    edited: row().last_edited_time,
  }
  const ja = { ...common, lang: 'ja', id: PAGE, title: 'テスト' }
  const en = { ...common, lang: 'en', id: EN, title: 'Step size' }
  assert.deepEqual(await client.listPosts(), [ja, en])
  assert.deepEqual(await client.listPosts(), [ja])
  assert.deepEqual(await client.listPosts(), [en])
  await assert.rejects(client.listPosts(), /紐付いていない/)
})

await test('URL ownership and edition slots cannot be ambiguous, even across pages', async (t) => {
  const other = { ...article('other'), id: EN }
  const invalid = [
    [article(), { ...other, properties: article('example', [], [PAGE]).properties }],
    [article(), other],
    [article('slug', [PAGE], [PAGE])],
    [article('slug', [ARTICLE])],
    [article('slug', [PAGE, EN])],
    [article('../invalid')],
    [article('')],
  ]
  fake(
    t,
    ...invalid.flatMap((results) => [schema(), reply({ results, has_more: false })]),
    schema(),
    reply({ results: [article()], has_more: true, next_cursor: 'next' }),
    reply({ results: [{ ...article(), id: EN }], has_more: false }),
  )
  for (const group of invalid)
    await assert.rejects(client.listPosts(), NotionError, JSON.stringify(group))
  await assert.rejects(client.listPosts(), /重複/)
})

await test('malformed or partial results never count as a complete list', async (t) => {
  const malformed = [
    { results: [{}], has_more: false },
    { results: [], has_more: false, request_status: { type: 'incomplete' } },
    { results: [row()], has_more: false, next_cursor: 'another-page' },
    { results: [], has_more: true, next_cursor: null },
  ]
  fake(t, ...malformed.flatMap((value) => [schema(), reply(value)]))
  for (const value of malformed)
    await assert.rejects(client.listPosts(), NotionError, JSON.stringify(value))
})

await test('a repeated cursor stops pagination instead of looping', async (t) => {
  const loop = { results: [], has_more: true, next_cursor: 'same' }
  const { calls } = fake(t, schema(), reply(loop), reply(loop))
  await assert.rejects(client.listPosts(), /最後まで/)
  assert.equal(calls.length, 3)
})

await test('Markdown v2 retries 429 and 529, respects Retry-After', async (t) => {
  const delays: number[] = []
  t.mock.method(timers, 'setTimeout', async (n: number) => {
    delays.push(n)
  })
  const { calls } = fake(
    t,
    reply({}, 429, { 'retry-after': '4' }),
    reply({}, 529),
    reply({ markdown: '本文 $x$', truncated: false, unknown_block_ids: [] }),
  )
  assert.equal(await client.markdown(PAGE), '本文 $x$')
  assert.deepEqual(delays, [4000, 2000])
  assert.equal(calls[0].options.path, `/v1/pages/${PAGE}/markdown?markdown_version=v2`)
})

await test('a long Retry-After also applies to subsequent polls on the same connection', async (t) => {
  const throttled = new Notion(TOKEN, DB)
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const { calls } = fake(
    t,
    reply({}, 429, { 'retry-after': '90' }),
    schema(),
    reply({ results: [], has_more: false }),
  )
  await assert.rejects(throttled.markdown(PAGE), /混雑/)
  now = 30_000
  await assert.rejects(throttled.listPosts(), /混雑/)
  assert.equal(calls.length, 1)
  now = 90_000
  assert.deepEqual(await throttled.listPosts(), [])
  assert.equal(calls.length, 3)
})

await test('a removed page or image is distinct from a disconnected data source', async (t) => {
  fake(t, reply({}, 404), reply({}, 404), reply({}, 404))
  const missingContent = (e: unknown) =>
    e instanceof NotionError && e.status === undefined && e.message.includes('次回')
  await assert.rejects(client.markdown(PAGE), missingContent)
  await assert.rejects(client.articleImage(`notion-file-block://${PAGE}/${DB}`), missingContent)
  await assert.rejects(client.listPosts(), { name: 'NotionError', status: 404 })
})

await test('partial Markdown fails safely', async (t) => {
  fake(
    t,
    reply({ markdown: '一部', truncated: true }),
    reply({ markdown: '一部', unknown_block_ids: [PAGE] }),
    reply({ markdown: '<unknown url="secret" />' }),
  )
  for (let i = 0; i < 3; i++) await assert.rejects(client.markdown(PAGE), NotionError)
})

await test('HTTP errors never follow redirects or leak response bodies or tokens', async (t) => {
  const { calls } = fake(
    t,
    ...[301, 400, 401, 403, 404, 500].map((status) => reply({ message: TOKEN }, status)),
  )
  for (const status of [301, 400, 401, 403, 404, 500, undefined]) {
    await assert.rejects(client.listPosts(), (e: unknown) => {
      assert.ok(e instanceof NotionError)
      assert.equal(e.status, status)
      assert.doesNotMatch(e.message, /test-secret|signature/)
      return true
    })
  }
  assert.equal(calls.length, 7)
  assert.doesNotMatch(JSON.stringify(client), /test-secret/)
})

await test('image block resolves to pinned public address with original TLS host and no authorization', async (t) => {
  const { calls } = fake(
    t,
    reply({ type: 'image', image: { type: 'file', file: { url: SIGNED } } }),
    reply(PNG),
    reply({ type: 'paragraph' }),
  )
  const ref = `notion-file-block://${PAGE}/${DB}?name=figure.png`
  assert.deepEqual(await client.articleImage(ref), { data: PNG, ext: '.png' })
  assert.equal(calls[0].options.path, '/v1/blocks/' + PAGE)
  const image = calls[1].options
  assert.equal(image.hostname, '93.184.216.34')
  assert.equal(image.servername, 'example.org')
  assert.equal(image.agent, false)
  assert.deepEqual(image.headers, { Host: 'example.org' })
  assert.equal(image.path, '/abc.png?signature=private%2Ftoken')
  await assert.rejects(client.articleImage(ref), NotionError)
})

await test('formats are detected from file bytes', async (t) => {
  fake(
    t,
    reply(Buffer.from('ffd8ff', 'hex')),
    reply(Buffer.from('GIF89a')),
    reply(Buffer.from('RIFF1234WEBP')),
  )
  for (const ext of ['.jpg', '.gif', '.webp'])
    assert.equal((await client.articleImage(SIGNED)).ext, ext)
})

await test('redirects, SVG, oversize and truncated content rejected without disclosing the URL', async (t) => {
  fake(
    t,
    reply({}, 302),
    reply(Buffer.from('<svg/>')),
    reply(PNG, 200, { 'content-length': '10485761' }),
    reply(PNG, 200, { 'content-length': '100' }),
    reply(Buffer.alloc(10485761)),
  )
  for (let i = 0; i < 5; i++)
    await assert.rejects(
      client.articleImage(SIGNED),
      (e: unknown) => e instanceof NotionError && !e.message.includes('signature'),
    )
})

await test('invalid URL never reaches DNS', async (t) => {
  const { dnsLookup } = fake(t)
  for (const url of [
    'http://example.org',
    'file:///a.png',
    'https://user@example.org',
    'https://example.org:8080',
    SIGNED + '\n',
  ]) {
    await assert.rejects(client.articleImage(url), NotionError)
  }
  assert.equal(dnsLookup.mock.callCount(), 0)
})

await test('one private answer rejects the complete DNS result before opening a socket', async (t) => {
  const { calls, dnsLookup } = fake(t)
  for (const address of [
    '127.0.0.1',
    '10.1.1.1',
    '169.254.169.254',
    '::1',
    '2::1',
    'ff02::1',
    '::ffff:127.0.0.1',
  ]) {
    dnsLookup.mock.mockImplementation(async () => [
      { address: '93.184.216.34', family: 4 },
      { address, family: 4 },
    ])
    await assert.rejects(client.articleImage(SIGNED), NotionError)
  }
  assert.equal(calls.length, 0)
})

await test('the Notion client has no built-in data source', () => {
  assert.throws(() => new Notion(TOKEN, ''), /NOTION_DATA_SOURCE_ID/)
})
