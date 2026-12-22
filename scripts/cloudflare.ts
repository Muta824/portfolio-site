import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { NotionError, requireSourceId } from './articles.ts'

export function requireProduction(env: NodeJS.ProcessEnv) {
  if (env.WORKERS_CI !== '1' || env.WORKERS_CI_BRANCH !== 'main' || env.DEPLOY_ENABLED !== 'true') {
    throw new NotionError('公開は有効化済みの Workers Builds の main からのみ実行できます。')
  }
}

// The revision and assets travel in the same Worker version, including on rollback.
export function runWrangler(revision: string, dryRun: boolean) {
  if (!dryRun) requireProduction(process.env)
  const source = requireSourceId(process.env.NOTION_DATA_SOURCE_ID)
  execFileSync(
    process.execPath,
    [
      resolve('node_modules/wrangler/bin/wrangler.js'),
      'deploy',
      ...(dryRun ? ['--dry-run'] : []),
      '--var',
      'PUBLISHED_REVISION:' + revision,
      '--var',
      'NOTION_DATA_SOURCE_ID:' + source,
    ],
    { stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
  )
}
