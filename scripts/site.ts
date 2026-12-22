import { fingerprint, normalize, pageKey } from './articles.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { articlePath } from '../src/lib/paths.ts'
import type { Post, Row } from '../src/lib/types.ts'
import { ArticleError, imageSources, renderBlocks } from '../src/lib/render.ts'
import { imageExtension, NotionError, type Notion } from './notion.ts'

export const ROOT = fileURLToPath(new URL('../', import.meta.url))
export const CACHE = join(ROOT, '.runtime')
export type Source = Pick<Notion, 'listPosts' | 'markdown' | 'articleImage'>
export interface Generation {
  generation: string
  source: 'connector' | 'api'
  updated: string
  fingerprint: string
  count: number
}

interface Snapshot {
  posts: Array<Omit<Row, 'lang'> & { lang?: Row['lang']; body: string }>
  images: Record<string, string>
}

// The connector bridge is an explicit local import. CI always requires a live Notion read.
export async function snapshot(file: string): Promise<Source> {
  const data = JSON.parse(await readFile(file, 'utf8')) as Snapshot
  const bodies = new Map(data.posts.map((p) => [p.id, p.body]))
  return {
    listPosts() {
      return Promise.resolve(
        data.posts.map(({ body: _, ...row }) => ({ ...row, lang: row.lang ?? 'ja' })),
      )
    },
    markdown(id) {
      const text = bodies.get(id)
      if (text == null) return Promise.reject(new NotionError('本文がありません。'))
      return Promise.resolve(text)
    },
    async articleImage(url) {
      const name = data.images[url]
      if (
        !/^(?:media\/(?:ja\/)?(?:blog|notes)\/[a-z0-9-]+\/)?[\w-]+\.(png|jpe?g|gif|webp)$/i.test(
          name,
        )
      )
        throw new NotionError('画像のファイル名を確認してください。')
      const dataBuffer = await readFile(resolve(dirname(file), name))
      return { data: dataBuffer, ext: imageExtension(dataBuffer) }
    },
  }
}

// The local cache must survive signed attachment URLs expiring. Store stable
// references in the Markdown so offline builds also pick up renderer changes.
async function downloadImages(
  client: Source,
  row: Row,
  folder: string,
  body: string,
  cache?: Snapshot,
) {
  const images: Record<string, string> = {}
  const base = join('media', articlePath(row))
  const urls = imageSources(body)
  if (urls.length) await mkdir(join(folder, base), { recursive: true })
  for (const [index, url] of urls.entries()) {
    const { data, ext } = await client.articleImage(url)
    if (ext !== imageExtension(data)) throw new NotionError('画像の形式が正しくありません。')
    const name = 'image-' + (index + 1) + ext
    await writeFile(join(folder, base, name), data)
    images[url] = articlePath(row) + name
  }
  if (cache) {
    // Replace longer URLs first: one URL may be a prefix of another.
    for (const url of urls.sort((a, b) => b.length - a.length)) {
      const path = images[url]
      const privateUrl = url.startsWith('notion-file-block:') || url.includes('?')
      const ref = privateUrl ? 'notion-file-block://local' + path : url
      cache.images[ref] = 'media' + path
      if (privateUrl) body = body.replaceAll(url, ref).replaceAll(url.replaceAll('&', '&amp;'), ref)
    }
    if (/X-Amz-(Signature|Credential)=/i.test(body)) {
      throw new NotionError('署名付き画像 URL が本文に残っています。画像を貼り直してください。')
    }
    cache.posts.push({ ...row, body })
  }
  return images
}

export async function materialize(
  client: Source,
  input: Row[],
  folder: string,
  keepSnapshot = false,
) {
  const rows = normalize(input)
  const links = Object.fromEntries(rows.map((r) => [pageKey(r.id), articlePath(r)]))
  const posts: Post[] = []
  const cache: Snapshot | undefined = keepSnapshot ? { posts: [], images: {} } : undefined
  for (const row of rows) {
    try {
      const body = await client.markdown(row.id)
      const images = await downloadImages(client, row, folder, body, cache)
      posts.push({ ...row, blocks: renderBlocks(body, images, links, row.lang) })
    } catch (error) {
      const context = process.env.CI ? '掲載中の記事' : '「' + row.title.slice(0, 50) + '」'
      if (error instanceof NotionError)
        throw new NotionError(context + '　' + error.message, error.status)
      if (error instanceof ArticleError) throw new NotionError(context + '　' + error.message)
      throw error
    }
  }
  await writeFile(join(folder, 'posts.json'), JSON.stringify(posts))
  if (cache) await writeFile(join(folder, 'source.json'), JSON.stringify(cache))
  return rows
}

async function render(input: string, output: string) {
  const env: NodeJS.ProcessEnv = {
    PORTFOLIO_INPUT: input,
    PORTFOLIO_OUTPUT: output,
    ASTRO_TELEMETRY_DISABLED: '1',
  }
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'CI', 'SystemRoot'])
    if (process.env[k]) env[k] = process.env[k]
  try {
    await promisify(execFile)(process.execPath, [join(ROOT, 'node_modules/.bin/astro'), 'build'], {
      cwd: ROOT,
      env,
      timeout: 240000,
      maxBuffer: 4 * 1024 * 1024,
    })
  } catch (e) {
    if (process.env.DEBUG_BUILD === '1' && !process.env.CI) console.error(e)
    throw new NotionError('Astro の生成に失敗しました。npm run check で構成を確認してください。')
  }
  if (existsSync(join(input, 'media'))) await cp(join(input, 'media'), output, { recursive: true })
}

async function verifyOutput(rows: Row[], output: string) {
  const expected = new Set([
    'index.html',
    '404.html',
    'notes/index.html',
    'blog/index.html',
    'ja/index.html',
    'ja/notes/index.html',
    'ja/blog/index.html',
    // The original unprefixed path holds either English content or a legacy redirect.
    ...rows.flatMap((p) =>
      [articlePath(p), articlePath(p, 'en')].map((path) => path.slice(1) + 'index.html'),
    ),
  ])
  for (const name of await readdir(output, { recursive: true })) {
    if (name.endsWith('.html')) {
      if (!expected.delete(name)) throw new NotionError('意図しないページが生成されました。')
      const html = await readFile(join(output, name), 'utf8')
      if (/notion-file-block:\/\/|X-Amz-Signature=|__CSRF__|\/_sync\/connect/i.test(html))
        throw new NotionError('非公開の参照が含まれているため、生成を中止しました。')
    }
    if (
      /^_sync(?:\/|$)|(?:^|\/)(?:\.|(?:source|posts)\.json$|.*\.(?:ts|tsx|md|astro|py)$)/.test(name)
    )
      throw new NotionError('出力するファイルの種類を確認してください。')
  }
  if (expected.size) throw new NotionError('一部のページを生成できませんでした。')
}

// Both the local server and the deployment job verify a complete generation
// before switching readers over to it.
export async function generateSite(
  client: Source,
  input: Row[],
  folder: string,
  keepSnapshot = false,
) {
  const output = join(folder, 'site')
  const rows = await materialize(client, input, folder, keepSnapshot)
  await render(folder, output)
  await verifyOutput(rows, output)
  if (fingerprint(await client.listPosts()) !== fingerprint(rows)) {
    throw new NotionError('生成中に記事が変わりました。再取得してください。')
  }
}

export function current(cache = CACHE): Generation | null {
  try {
    const m = JSON.parse(readFileSync(join(cache, 'astro.json'), 'utf8')) as Generation
    if (
      /^astro-[a-zA-Z0-9_-]+$/.test(m.generation) &&
      existsSync(join(cache, m.generation, 'site', 'index.html'))
    )
      return m
  } catch {
    /* first start */
  }
  return null
}

export async function sync(
  client: Source,
  source: Generation['source'],
  force = false,
  active: () => boolean = () => true,
  cache = CACHE,
) {
  const rows = await client.listPosts()
  const hash = fingerprint(rows)
  const previous = current(cache)
  if (!active()) return
  if (
    !force &&
    previous?.fingerprint === hash &&
    existsSync(join(cache, previous.generation, 'source.json'))
  )
    return
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const folder = await mkdtemp(join(cache, 'astro-'))
  const generation = basename(folder)
  let committed = false
  try {
    await generateSite(client, rows, folder, true)
    if (!active()) return
    const m: Generation = {
      generation,
      source,
      updated: new Date().toISOString(),
      count: rows.length,
      fingerprint: hash,
    }
    const manifest = join(folder, 'manifest.tmp')
    writeFileSync(manifest, JSON.stringify(m))
    renameSync(manifest, join(cache, 'astro.json'))
    committed = true
    if (previous)
      await rm(join(cache, previous.generation), { recursive: true, force: true }).catch(() => {})
    return m
  } finally {
    if (!committed) await rm(folder, { recursive: true, force: true })
  }
}
