/** Read-only server-side Notion client. Don't forward response bodies or signed URLs to logs. */
import dns from 'node:dns/promises'
import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import timers from 'node:timers/promises'
import ipaddr from 'ipaddr.js'
import type { Row } from '../src/lib/types.ts'
import {
  requireSourceId,
  NOTION_VERSION,
  NotionError,
  asString,
  object,
  publishedRows,
  uuid,
  type Item,
} from './articles.ts'

export { NotionError } from './articles.ts'

const MAX_RETRIES = 2
const MAX_RETRY_SECONDS = 60
const BUSY = 'Notion が混雑しています。時間を置いて再試行してください。'
const MAX_IMAGE = 10 * 1024 * 1024
const MAX_JSON = 16 * 1024 * 1024

function request(options: https.RequestOptions, body?: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.request({ ...options, signal: AbortSignal.timeout(20_000) }, resolve)
    req.once('error', reject)
    req.end(body)
  })
}

async function readLimited(response: IncomingMessage, limit: number) {
  const size = Number(response.headers['content-length'] ?? -1)
  const error =
    limit === MAX_IMAGE ? '画像は 10 MiB 以下にしてください。' : 'データの容量制限を超えました。'
  if (size > limit) {
    response.destroy()
    throw new NotionError(error)
  }
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw new NotionError('受信したデータの形式が不正です。')
    length += chunk.length
    if (length > limit) throw new NotionError(error)
    chunks.push(chunk)
  }
  if (size !== -1 && size !== length)
    throw new NotionError('データを最後まで取得できませんでした。')
  return Buffer.concat(chunks, length)
}

export function imageExtension(data: Buffer): string {
  const prefix = data.toString('latin1', 0, 12)
  if (prefix.startsWith('\x89PNG\r\n\x1a\n')) return '.png'
  if (prefix.startsWith('\xff\xd8\xff')) return '.jpg'
  if (prefix.startsWith('GIF87a') || prefix.startsWith('GIF89a')) return '.gif'
  if (prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP') return '.webp'
  throw new NotionError('画像は PNG、JPEG、GIF、WebP を使用してください。')
}

async function downloadImage(url: URL) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new NotionError('画像には公開 HTTPS アドレスを指定してください。')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const targets = await dns.lookup(host, { all: true, order: 'ipv4first' })
  if (!targets.length) throw new NotionError('画像の配信元が見つかりません。')
  for (const { address } of targets) {
    const ip = ipaddr.parse(address)
    // IPv6 global unicast addresses must be in 2000::/3 as well.
    if (
      ip.range() !== 'unicast' ||
      (ip.kind() === 'ipv6' && !/^[23][0-9a-f]{3}:/.test(ip.toNormalizedString()))
    ) {
      throw new NotionError('ローカルまたは予約済みアドレスからは画像を取得できません。')
    }
  }
  // Connect to the checked IP, keeping the original host for TLS. Never follow redirects.
  for (const { address } of targets) {
    const res = await request({
      hostname: address,
      servername: isIP(host) ? '' : host,
      agent: false,
      path: url.pathname + url.search,
      headers: { Host: url.host },
    }).catch(() => null)
    if (!res) continue
    if (res.statusCode !== 200) {
      res.destroy()
      throw new NotionError('画像を取得できません。直接参照できる画像を使用してください。')
    }
    const data = await readLimited(res, MAX_IMAGE)
    return { data, ext: imageExtension(data) }
  }
  throw new NotionError('画像の配信元へ安全に接続できませんでした。')
}

const HINTS: Record<number, string> = {
  400: '記事管理の列名・種類と設定を確認してください。',
  401: '読み取り用トークンを確認してください。',
  403: '記事管理への読み取り権限を確認してください。',
  404: '記事管理の接続設定とデータソース ID を確認してください。',
}

export class Notion {
  readonly #token: string
  readonly #sourceId: string
  #retryAt = 0

  constructor(token: string, dataSourceId = process.env.NOTION_DATA_SOURCE_ID) {
    this.#token = token.trim()
    if (!/^[!-~]+$/.test(this.#token))
      throw new NotionError('Notion の読み取り用トークンを確認してください。')
    this.#sourceId = requireSourceId(dataSourceId)
  }

  async #api(path: string, payload?: Item): Promise<Item> {
    if (Date.now() < this.#retryAt) throw new NotionError(BUSY)
    const options = {
      hostname: 'api.notion.com',
      path: '/v1' + path,
      method: payload ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + this.#token,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
    }
    const body = JSON.stringify(payload)
    try {
      for (let attempt = 0; ; attempt++) {
        const res = await request(options, body)
        const status = res.statusCode ?? 0
        if (status === 200) {
          const json = await readLimited(res, MAX_JSON)
          return object(JSON.parse(json.toString('utf8')))
        }
        res.destroy()
        // A page may disappear between listing posts and loading its body or images.
        // Leave the connection in place so the next list refresh can withdraw it.
        if (status === 404 && !path.startsWith('/data_sources/')) {
          throw new NotionError(
            '記事または画像が見つかりません。次回の同期で記事一覧を再取得します。',
          )
        }
        if (status !== 429 && status !== 529) {
          const hint = HINTS[status] ?? '時間を置いて再試行してください。'
          throw new NotionError(`Notion API (HTTP ${status}) ${hint}`, status)
        }
        const delay = Math.max(1, Number(res.headers['retry-after'] ?? 2 ** attempt))
        if (!Number.isFinite(delay)) throw new NotionError(BUSY, status)
        if (attempt >= MAX_RETRIES || delay > MAX_RETRY_SECONDS) {
          // The local polling interval can be shorter than Notion's Retry-After.
          this.#retryAt = Date.now() + delay * 1000
          throw new NotionError(BUSY, status)
        }
        await timers.setTimeout(delay * 1000)
      }
    } catch (error) {
      if (error instanceof NotionError) throw error
      throw new NotionError('Notion API との通信または応答の読み取りに失敗しました。')
    }
  }

  listPosts(): Promise<Row[]> {
    return publishedRows((path, payload) => this.#api(path, payload), this.#sourceId)
  }

  async markdown(id: string): Promise<string> {
    const page = await this.#api(`/pages/${uuid(id)}/markdown?markdown_version=v2`)
    const unknown = page.unknown_block_ids
    if (
      typeof page.markdown !== 'string' ||
      page.truncated ||
      /<unknown(?:\s|\/?>)/.test(page.markdown) ||
      (unknown != null && (!Array.isArray(unknown) || unknown.length))
    ) {
      throw new NotionError(
        '本文をすべて取得できません。記事の長さ・非対応ブロック・権限を確認してください。',
      )
    }
    return page.markdown
  }

  async articleImage(url: string): Promise<{ data: Buffer; ext: string }> {
    try {
      if (/[\p{Cc}\s\\]/u.test(url)) throw new Error()
      let source = new URL(url)
      if (source.protocol === 'notion-file-block:') {
        const block = await this.#api(`/blocks/${uuid(source.host)}`)
        if (block.type !== 'image' || block.in_trash || block.archived) {
          throw new NotionError('Notion の画像ブロックを取得できません。')
        }
        const image = object(block.image)
        const kind = image.type
        if (kind !== 'file' && kind !== 'external')
          throw new NotionError('Notion の画像 URL を取得できません。')
        source = new URL(asString(object(image[kind]).url))
      }
      return await downloadImage(source)
    } catch (error) {
      if (error instanceof NotionError) throw error
      throw new NotionError('公開 HTTPS 画像の URL と通信環境を確認してください。')
    }
  }
}
