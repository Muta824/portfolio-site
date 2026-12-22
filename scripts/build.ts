import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { Notion, NotionError } from './notion.ts'
import { CACHE, ROOT, current, generateSite, snapshot, sync } from './site.ts'
import { fingerprint } from './articles.ts'
import { requireProduction, runWrangler } from './cloudflare.ts'

// Swap complete directories on the same filesystem. Keep the backup outside the
// staging directory so even a failed rollback cannot delete the previous output.
export async function installOutput(staged: string, destination: string) {
  const backup = dirname(staged) + '.previous'
  const hadOutput = existsSync(destination)
  if (hadOutput) await rename(destination, backup)
  try {
    await rename(staged, destination)
  } catch (error) {
    if (hadOutput) await rename(backup, destination)
    throw error
  }
  if (hadOutput) await rm(backup, { recursive: true, force: true })
}

async function localSource() {
  const last = current()
  const file = last && join(CACHE, last.generation, 'source.json')
  if (!file || !existsSync(file)) {
    throw new NotionError('npm run dev の同期設定から Notion に接続し、記事を再取得してください。')
  }
  return snapshot(file)
}

async function build() {
  const { values } = parseArgs({
    options: {
      demo: { type: 'boolean' },
      import: { type: 'string' },
      notion: { type: 'boolean' },
      deploy: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
  })
  const dryRun = Boolean(values['dry-run'])
  if (values.deploy && !dryRun) requireProduction(process.env)
  if (process.env.WORKERS_CI) process.env.CI = 'true'
  const token = process.env.NOTION_TOKEN
  delete process.env.NOTION_TOKEN
  const requiresNotion = process.env.CI || values.notion || values.deploy
  if (values.demo && (requiresNotion || dryRun || values.import !== undefined))
    throw new NotionError('デモはローカル専用です。')
  if (values.import !== undefined) {
    if (requiresNotion) throw new NotionError('公開用ビルドではファイルを取り込めません。')
    const result = await sync(await snapshot(values.import), 'connector', true)
    console.log('Notion から ' + result?.count + ' 件を取り込みました。')
    return
  }
  if (requiresNotion && !token) throw new NotionError('公開用の生成には NOTION_TOKEN が必要です。')
  const source = values.demo
    ? await snapshot(join(ROOT, 'examples/articles.json'))
    : token
      ? new Notion(token)
      : await localSource()
  const rows = await source.listPosts()
  await mkdir(CACHE, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(CACHE, 'build-astro-'))
  try {
    await generateSite(source, rows, dir)
    await installOutput(join(dir, 'site'), join(ROOT, 'dist'))
    console.log('dist/ に静的サイトを生成しました。')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  if (values.deploy || dryRun) runWrangler(fingerprint(rows), dryRun)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  build().catch((error: unknown) => {
    console.error(
      error instanceof NotionError
        ? error.message
        : 'ビルドに失敗しました。設定やファイルを確認してください。',
    )
    if (process.env.DEBUG_BUILD === '1' && !process.env.CI) console.error(error)
    process.exitCode = 1
  })
}
