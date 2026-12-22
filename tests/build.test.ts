import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { installOutput } from '../scripts/build.ts'
import { materialize, snapshot, type Source } from '../scripts/site.ts'
import type { Row } from '../src/lib/types.ts'

const post: Row = {
  lang: 'ja',
  id: '01234567-89ab-cdef-0123-456789abcdef',
  kind: 'notes',
  slug: 'sample',
  title: 'テスト',
  topic: 'テスト',
  date: '2026-12-01',
  edited: 'v1',
}

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'portfolio-build-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

await test('offline builds regenerate articles from Markdown without retaining signed URLs', async (t) => {
  const dir = await sandbox(t)
  const photo = Buffer.from('89504e470d0a1a0a', 'hex')
  const client: Source = {
    listPosts: () => Promise.resolve([post]),
    markdown: () =>
      Promise.resolve(
        '例 $x$\n\n<image source="https://example.org/image.png?t=123&amp;X-Amz-Signature=temporary">例</image>',
      ),
    articleImage: () => Promise.resolve({ ext: '.png', data: photo }),
  }
  await materialize(client, [post], dir, true)
  const sourcePath = join(dir, 'source.json')
  const source = await readFile(sourcePath, 'utf8')
  assert(!source.includes('temporary'))
  assert(source.includes('例 $x$'))
  const expected = await readFile(join(dir, 'posts.json'), 'utf8')
  assert.match(expected, /katex/)
  await rm(join(dir, 'posts.json'))
  const offline = await snapshot(sourcePath)
  const output = join(dir, 'rebuilt')
  await mkdir(output)
  await materialize(offline, await offline.listPosts(), output)
  assert.equal(await readFile(join(output, 'posts.json'), 'utf8'), expected)
  assert.deepEqual(await readFile(join(output, 'media/ja/notes/sample/image-1.png')), photo)
  assert(!existsSync(join(output, 'source.json')))
})

await test('errors identify invalid equations instead of hiding the renderer failure', async (t) => {
  const dir = await sandbox(t)
  const fake: Source = {
    listPosts: () => Promise.resolve([post]),
    markdown: () => Promise.resolve('$$\ninvalid'),
    articleImage: () => Promise.reject(new Error('Unexpected image')),
  }
  await assert.rejects(materialize(fake, [post], dir), /数式/)
})

await test('failed installs retain the previous dist and successful installs remove withdrawn pages', async (t) => {
  const dir = await sandbox(t)
  const next = join(dir, 'stage', 'site')
  const dest = join(dir, 'dist')
  await mkdir(dest)
  await writeFile(join(dest, 'withdrawn.html'), 'previous')
  await assert.rejects(installOutput(next, dest))
  assert.equal(await readFile(join(dest, 'withdrawn.html'), 'utf8'), 'previous')
  await mkdir(next, { recursive: true })
  await writeFile(join(next, 'index.html'), 'new')
  await installOutput(next, dest)
  assert(!existsSync(join(dest, 'withdrawn.html')))
  assert.equal(await readFile(join(dest, 'index.html'), 'utf8'), 'new')
})
