import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { contentType } from 'mime-types'
import { ROOT, current } from './site.ts'
import { LocalSync } from './local-sync.ts'

const host = '127.0.0.1'
const interval = 30_000
const adminDir = join(ROOT, 'scripts/admin')
const adminFiles = new Map([
  ['/_sync/status.js', 'status.js'],
  ['/_sync/style.css', 'style.css'],
  ['/_sync/reload.js', 'reload.js'],
])
const policy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

function send(
  res: ServerResponse,
  status: number,
  data: string | Buffer,
  mime = 'text/html; charset=utf-8',
) {
  res.writeHead(status, { 'Content-Type': mime, 'Content-Length': Buffer.byteLength(data) })
  res.end(res.req.method === 'HEAD' ? undefined : data)
}

function redirectToSettings(res: ServerResponse) {
  res.setHeader('Location', '/_sync/')
  send(res, 303, '')
}

async function settingsAction(
  req: IncomingMessage,
  res: ServerResponse,
  state: LocalSync,
  path: string,
  csrf: string,
) {
  const { headers } = req
  if (
    headers.origin !== 'http://' + headers.host ||
    headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded'
  ) {
    return send(res, 403, '送信元を確認してください。')
  }
  const n = Number(headers['content-length'])
  if (!(n > 0 && n <= 4096)) return send(res, 400, '入力を確認してください。')
  let body = ''
  for await (const chunk of req) body += chunk
  const form = new URLSearchParams(body)
  if (form.get('csrf') !== csrf) return send(res, 403, '同期設定を開き直してください。')
  switch (path) {
    case '/_sync/connect':
      state.connect(form.get('token') ?? '')
      break
    case '/_sync/refresh':
      void state.refresh(true)
      break
    case '/_sync/disconnect':
      state.connect()
      break
    default:
      return send(res, 404, '見つかりません。')
  }
  redirectToSettings(res)
}

async function serveReader(res: ServerResponse, state: LocalSync, path: string) {
  const meta = current(state.cache)
  if (path === '/_version') return send(res, 200, meta?.generation || '', 'text/plain')
  if (!meta) return redirectToSettings(res)
  const site = join(state.cache, meta.generation, 'site')
  const file = extname(path) ? path : join(path, 'index.html')
  try {
    const data = await readFile(join(site, file))
    if (!file.endsWith('.html')) {
      return send(res, 200, data, contentType(extname(file)) || 'application/octet-stream')
    }
    const reload =
      '<script src="/_sync/reload.js" data-generation="' + meta.generation + '" defer></script>'
    send(res, 200, data.toString().replace('</body>', reload + '</body>'))
  } catch (error) {
    if (!(
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(String(error.code))
    ))
      throw error
    send(res, 404, await readFile(join(site, '404.html')))
  }
}

async function route(req: IncomingMessage, res: ServerResponse, state: LocalSync, csrf: string) {
  const { headers } = req
  const foreign = ['cross-site', 'same-site'].includes(headers['sec-fetch-site'] || '')
  if (
    headers.host !== host + ':' + req.socket.localPort ||
    (foreign && headers['sec-fetch-mode'] !== 'navigate')
  ) {
    return send(res, 403, '127.0.0.1 で開いてください。')
  }
  const path = decodeURIComponent((req.url || '/').split('?')[0])
  if (
    !/^\/(?!\/)/.test(path) ||
    /[\\\p{Cc}]/u.test(path) ||
    path.split('/').some((p) => p.startsWith('.'))
  ) {
    return send(res, 404, '見つかりません。')
  }
  if (req.method === 'POST') return settingsAction(req, res, state, path, csrf)
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '')
  if (path === '/_sync/' || path === '/_sync') {
    const html = await readFile(join(adminDir, 'index.html'), 'utf8')
    return send(res, 200, html.replaceAll('__CSRF__', csrf))
  }
  if (path === '/_sync/status')
    return send(res, 200, JSON.stringify(state.status()), 'application/json')
  const file = adminFiles.get(path)
  if (file)
    return send(res, 200, await readFile(join(adminDir, file)), contentType(file) || 'text/plain')
  return serveReader(res, state, path)
}

export function localServer(state = new LocalSync()) {
  const csrf = randomBytes(32).toString('hex')
  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', policy)
    void route(req, res, state, csrf).catch((error) => {
      if (!res.headersSent)
        send(res, error instanceof URIError ? 400 : 500, '再読み込みしてください。')
    })
  })
}

async function isRunning(url: string) {
  try {
    const response = await fetch(url + '_sync/status', {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    })
    const data: unknown = await response.json()
    return response.ok && typeof data === 'object' && data !== null && 'connected' in data
  } catch {
    return false
  }
}

async function start() {
  process.umask(0o077)
  const port = Number(process.env.PORT || 8765)
  const state = new LocalSync()
  const server = localServer(state)
  const url = 'http://' + host + ':' + port + '/'
  const token = process.env.NOTION_TOKEN
  delete process.env.NOTION_TOKEN
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
    if (token) state.connect(token)
    setInterval(() => void state.refresh(), interval).unref()
    console.log('サイト　' + url + '\n同期設定　' + url + '_sync/\n停止は Control+C')
  } catch (error) {
    if (!(
      error instanceof Error &&
      'code' in error &&
      error.code === 'EADDRINUSE' &&
      (await isRunning(url))
    )) {
      throw error
    }
    console.log('起動済みです。')
  }
  if (process.argv.includes('--open') && process.platform === 'darwin') {
    spawn('/usr/bin/open', [url + '_sync/'], { stdio: 'ignore' }).unref()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await start()
}
