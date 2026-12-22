import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import type { Row } from '../src/lib/types.ts'
import { NotionError } from '../scripts/notion.ts'
import { fingerprint, normalize } from '../scripts/articles.ts'
import { current, sync, type Source } from '../scripts/site.ts'
import { LocalSync } from '../scripts/local-sync.ts'
import { localServer } from '../scripts/server.ts'

const row: Row = {
  lang: 'ja',
  articleId: '00000000-0000-0000-0000-000000000010',
  id: '00000000-0000-0000-0000-000000000001',
  title: 'テスト用タイトル',
  slug: 'test',
  topic: 'テスト',
  date: '2026-12-01',
  edited: 'v1',
  kind: 'blog',
}

function assertLanguageSwitch(html: string, target: string) {
  const forms = html.match(/<form\b[^>]*class="language-form"[^>]*>.*?<\/form>/gs) ?? []
  assert.equal(forms.length, 1)
  const [form] = forms
  assert(form.includes(`action="${target}"`))
  assert.equal(form.match(/<button\b/g)?.length, 1)
  assert.match(form, /type="submit"/)
  assert.match(form, /<span>EN<\/span>\s*<span>JA<\/span>/)
  assert.doesNotMatch(form, /<a\b/)
}

function assertArchiveLinks(html: string, path: string, label: string) {
  const links = [...html.matchAll(/<a class="back" href="([^"]+)">([^<]+)<\/a>/g)]
  assert.equal(links.length, 2)
  for (const [, href, text] of links) {
    assert.equal(href, path)
    assert.equal(text.trim(), label)
  }
}

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'portfolio-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

await test('slug fallback, title validation and duplicate protection', () => {
  assert.equal(normalize([{ ...row, slug: '' }])[0].slug, row.id.replaceAll('-', ''))
  for (const slug of ['../a', '/', '?a', '_', 'a'.repeat(97)])
    assert.throws(() => normalize([{ ...row, slug }]))
  assert.throws(() => normalize([{ ...row, title: ' ' }]))
  assert.throws(() => normalize([row, { ...row, id: row.id.replace(/1$/, '2') }]), /重複/)
  assert.notEqual(fingerprint([row]), fingerprint([{ ...row, edited: 'v2' }]))
  assert.notEqual(fingerprint([row]), fingerprint([]))
  const en: Row = { ...row, id: row.id.replace(/1$/, '2'), lang: 'en' }
  assert.equal(normalize([row, en]).length, 2)
  assert.throws(() => normalize([row, { ...en, articleId: en.id }]), /重複/)
  assert.throws(() => normalize([row, { ...en, kind: 'notes' }]), /重複/)
})

await test('CI refuses a missing token even when a local snapshot exists', () => {
  const proc = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/build.ts', '--notion'], {
    env: { ...process.env, CI: 'true', NOTION_TOKEN: '' },
    encoding: 'utf8',
  })
  assert.equal(proc.status, 1)
  assert.match(proc.stderr, /NOTION_TOKEN/)
})

await test('synchronization aborts if a draft is withdrawn during rendering', async (t) => {
  const cache = await sandbox(t)
  let calls = 0
  const fake: Source = {
    async listPosts() {
      return calls++ ? [] : [row]
    },
    async markdown() {
      return '本文'
    },
    async articleImage() {
      throw new Error()
    },
  }
  await assert.rejects(
    sync(fake, 'api', true, () => true, cache),
    /再取得/,
  )
  assert.equal(current(cache), null)
})

await test('a local session accepts only same-origin forms, serves Astro pages, and applies edits and withdrawals', async (t) => {
  const cache = await sandbox(t)
  let rows = [row]
  let body = '本文 $a^2$'
  const fake: Source = {
    async listPosts() {
      return rows
    },
    async markdown() {
      return body
    },
    async articleImage() {
      throw new Error()
    },
  }
  const state = new LocalSync(cache, () => fake)
  const server = localServer(state).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const origin = 'http://127.0.0.1:' + addr.port
  const get = (path: string) => fetch(origin + path, { redirect: 'manual' })
  const submit = (csrf: string, action = 'connect', sender = origin) =>
    fetch(origin + '/_sync/' + action, {
      method: 'POST',
      headers: { Origin: sender },
      body: new URLSearchParams({ csrf, token: 'local-placeholder' }),
      redirect: 'manual',
    })
  const page = await (await get('/_sync/')).text()
  for (const asset of ['status.js', 'reload.js', 'style.css']) {
    const res = await get('/_sync/' + asset)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /javascript|text\/css/)
  }
  const csrf = page.match(/name="csrf"\s+value="([^"]+)"/)?.[1]
  assert(csrf)
  assert.equal((await submit('wrong')).status, 403)
  assert.equal((await submit(csrf, 'connect', 'https://example.org')).status, 403)
  assert.equal((await get('/.git/config')).status, 404)
  assert.equal((await submit(csrf)).status, 303)
  while (state.status().running) await delay(30)
  assert.equal(state.status().error, '')
  assert.equal(state.status().count, 1)
  assert(!(await (await get('/_sync/status')).text()).includes('local-placeholder'))
  const initial = current(cache)!
  const home = await (await get('/')).text()
  assert.match(home, /<html lang="en"/)
  assertLanguageSwitch(home, '/ja/')
  const jaHome = await (await get('/ja/')).text()
  assertLanguageSwitch(jaHome, '/')
  for (const index of [home, await (await get('/blog/')).text()]) {
    assert(!index.includes(row.title))
    assert.doesNotMatch(index, /class="entry"/)
  }
  for (const index of [jaHome, await (await get('/ja/blog/')).text()]) {
    assert(index.includes(row.title))
    assert.match(index, /class="entry" href="\/ja\/blog\/test\/"/)
  }
  const legacy = await (await get('/blog/test/')).text()
  assert.match(legacy, /url=\/ja\/blog\/test\//)
  assert.doesNotMatch(legacy, /<article/)
  const japaneseOnly = await (await get('/ja/blog/test/')).text()
  assert.doesNotMatch(japaneseOnly, /language-switch/)
  assertArchiveLinks(japaneseOnly, '/ja/blog/', '← ブログ一覧')
  assert.doesNotMatch(home, /<astro-island\s/)
  assert.doesNotMatch(await (await get('/ja/blog/test/')).text(), /<astro-island\s/)
  const css = home.match(/href="(\/_astro\/[^"]+\.css)"/)?.[1]
  assert(css)
  assert.match((await get(css)).headers.get('content-type')!, /^text\/css/)
  assert.match((await get('/assets/mark.svg')).headers.get('content-type')!, /^image\/svg\+xml/)
  assert.match(await (await get('/ja/blog/test/')).text(), /katex/)
  await state.refresh()
  assert.equal(current(cache)?.generation, initial.generation)
  rows = [
    { ...row, edited: 'v2' },
    { ...row, lang: 'en', id: row.id.replace(/1$/, '2'), title: 'Translation' },
    {
      ...row,
      lang: 'en',
      id: row.id.replace(/1$/, '3'),
      title: 'English only',
      kind: 'notes',
      slug: 'other',
      articleId: '00000000-0000-0000-0000-000000000011',
    },
  ]
  body = '<unknown />'
  await state.refresh()
  assert(state.status().error)
  assert.equal(current(cache)?.generation, initial.generation)
  body = [
    '追記した内容',
    '```python',
    'print("</script>")',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    'A --> B',
    '```',
  ].join('\n')
  await state.refresh()
  const updated = await (await get('/ja/blog/test/')).text()
  assert.match(updated, /追記した内容/)
  assertLanguageSwitch(updated, '/blog/test/')
  assertArchiveLinks(updated, '/ja/blog/', '← ブログ一覧')
  const english = await (await get('/blog/test/')).text()
  assert.match(english, /<html lang="en"/)
  assertLanguageSwitch(english, '/ja/blog/test/')
  assertArchiveLinks(english, '/blog/', '← Back to Blog')
  assert.match(english, /Copy code/)
  const blog = await (await get('/blog/')).text()
  assert.match(blog, /Translation/)
  assert(!blog.includes(row.title))
  const jaBlog = await (await get('/ja/blog/')).text()
  assert(jaBlog.includes(row.title))
  assert.doesNotMatch(jaBlog, /Translation/)
  assertLanguageSwitch(jaBlog, '/blog/')
  const enHome = await (await get('/')).text()
  assert.match(enHome, /Translation/)
  assert(!enHome.includes(row.title))
  for (const index of [enHome, await (await get('/notes/')).text()]) {
    assert.match(index, /English only/)
    assert.match(index, /class="entry" href="\/notes\/other\/"/)
  }
  for (const index of [await (await get('/ja/')).text(), await (await get('/ja/notes/')).text()]) {
    assert.doesNotMatch(index, /English only|Translation|href="\/notes\/other\/"/)
  }
  const englishOnly = await (await get('/notes/other/')).text()
  assert.doesNotMatch(englishOnly, /language-switch/)
  assertArchiveLinks(englishOnly, '/notes/', '← Back to Research Notes')
  assert.equal((await get('/ja/notes/other/')).status, 404)
  assert.match(updated, /class="language-python"/)
  assert.match(updated, /&lt;\/script&gt;/)
  assert.match(updated, /class="mermaid"/)
  assert.equal(updated.match(/<astro-island\s/g)?.length, 2)
  assert.equal(updated.match(/client="visible"/g)?.length, 2)
  assert(!existsSync(join(cache, initial.generation)))
  rows = []
  await state.refresh()
  assert.equal(state.status().count, 0)
  assert.equal((await get('/blog/test/')).status, 404)
  const removed = await get('/ja/blog/test/')
  assert.equal(removed.status, 404)
  assert.match(await removed.text(), /記事が見つかりません/)
  assert.equal((await get('/posts.json')).status, 404)
  assert.equal((await get('/source.json')).status, 404)
  assert.equal((await get('/.runtime/astro.json')).status, 404)
  assert(!(await (await get('/')).text()).includes(row.title))
  assert.equal((await submit(csrf, 'disconnect')).status, 303)
  assert(!state.status().connected)
})

await test('invalid API access disconnects without disclosing the token', async (t) => {
  const cache = await sandbox(t)
  const state = new LocalSync(cache, () => ({
    async listPosts() {
      throw new NotionError('アクセス権を確認してください。', 403)
    },
    async markdown() {
      throw new Error()
    },
    async articleImage() {
      throw new Error()
    },
  }))
  state.connect('local-placeholder')
  while (state.status().running) await delay(10)
  assert(!state.status().connected)
  assert(!JSON.stringify(state.status()).includes('local-placeholder'))
})

await test('the demo cannot replace content in CI or a production build', () => {
  for (const args of [['--notion'], ['--deploy'], []]) {
    const proc = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/build.ts', '--demo', ...args],
      {
        env: { ...process.env, CI: args.length ? '' : 'true', WORKERS_CI: '', NOTION_TOKEN: '' },
        encoding: 'utf8',
      },
    )
    assert.equal(proc.status, 1)
    assert.match(proc.stderr, /デモ|Workers Builds/)
  }
})
