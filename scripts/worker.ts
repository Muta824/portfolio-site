import { createHmac, timingSafeEqual } from 'node:crypto'
import { object, uuid, type Item } from './articles.ts'
import type { BuildEnv } from './rebuild.ts'
import type { Message } from './notion-updates.ts'

export { NotionUpdates } from './notion-updates.ts'

interface Env extends BuildEnv {
  ASSETS: { fetch(request: Request): Promise<Response> }
  UPDATES: { getByName(name: string): { fetch(url: string, init: RequestInit): Promise<Response> } }
  NOTION_WEBHOOK_SECRET?: string
  NOTION_WEBHOOK_SETUP?: string
}

const pageEvents = new Set([
  'page.created',
  'page.content_updated',
  'page.properties_updated',
  'page.deleted',
  'page.undeleted',
  'page.moved',
])
const maxBytes = 256 * 1024

function empty(status: number) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function readBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  let size = 0
  const parts: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(parts, size)
    size += value.length
    if (size > maxBytes) {
      await reader.cancel()
      return null
    }
    parts.push(value)
  }
}

function validSignature(raw: Buffer, signature: string, secret: string) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update(raw).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
}

function parseEvent(event: Item, source: string) {
  const type = event.type
  if (typeof type !== 'string') throw new Error()
  if (!pageEvents.has(type) && type !== 'data_source.content_updated') return null
  const entity = object(event.entity)
  const entityId = uuid(entity.id)
  if (type === 'data_source.content_updated') {
    if (entity.type !== 'data_source' || entityId !== uuid(source)) return null
  } else {
    if (entity.type !== 'page') return null
    // Moves may only include the new parent. Reconcile withdrawals against the live list.
    const data = event.data == null ? {} : object(event.data)
    if (data.parent && type !== 'page.moved' && type !== 'page.deleted') {
      const parent = object(data.parent)
      if (parent.type === 'data_source' && uuid(parent.id) !== uuid(source)) return null
    }
  }
  const time = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN
  const age = Date.now() - time
  // Notion retries deliveries for approximately 24 hours.
  if (!Number.isFinite(age) || age > 48 * 3600_000 || age < -300_000) throw new Error()
  return { id: uuid(event.id), editedPage: type === 'page.content_updated' ? entityId : null }
}

async function webhook(request: Request, env: Env) {
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || ''))
    return empty(415)
  const secret = env.NOTION_WEBHOOK_SECRET
  const signature = request.headers.get('X-Notion-Signature') || ''
  const setup = !secret && env.NOTION_WEBHOOK_SETUP === 'true'
  if (!secret && !setup) return empty(503)
  if (secret && !signature) return empty(401)
  if (Number(request.headers.get('Content-Length')) > maxBytes) return empty(413)
  const raw = await readBody(request)
  if (!raw) return empty(413)
  if (secret && !validSignature(raw, signature, secret)) return empty(401)

  let message: Message | null
  try {
    const body = object(JSON.parse(raw.toString('utf8')))
    if (setup) {
      const token = body.verification_token
      if (
        Object.keys(body).length !== 1 ||
        typeof token !== 'string' ||
        !/^[!-~]{16,512}$/.test(token)
      )
        return empty(400)
      // Notion can sign its initial challenge with the candidate token. This
      // checks consistency only. Trust the token only after verification in Notion.
      if (signature && !validSignature(raw, signature, token)) return empty(401)
      message = { verification: token }
    } else {
      if (!env.NOTION_DATA_SOURCE_ID) return empty(503)
      message = parseEvent(body, env.NOTION_DATA_SOURCE_ID)
      if (!message) return empty(200)
      if (!env.NOTION_TOKEN || !env.DEPLOY_HOOK_URL || !env.PUBLISHED_REVISION) return empty(503)
    }
  } catch {
    return empty(400)
  }

  // The private binding receives only the fields needed for setup or deduplication.
  const updates = env.UPDATES.getByName('articles')
  const result = await updates.fetch('https://updates.internal/', {
    method: 'POST',
    body: JSON.stringify(message),
  })
  return empty(result.status)
}

export default {
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname !== '/api/notion/webhook') return env.ASSETS.fetch(request)
    try {
      return await webhook(request, env)
    } catch {
      // An unacknowledged delivery can be retried by Notion.
      return empty(503)
    }
  },
}
