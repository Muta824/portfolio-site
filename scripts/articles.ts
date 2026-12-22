// Shared by the Node build and the webhook handler. No file, socket or Astro dependencies.
import { createHash } from 'node:crypto'
import type { Row } from '../src/lib/types.ts'

export const NOTION_VERSION = '2026-12-01'
const sharedFields = ['タイトル', '種類', 'テーマ', '状態', '掲載日']
const relationFields = ['URL管理', '日本語版', '英語版']
const legacyFields = ['URL名', '言語']
const INCOMPLETE_LIST = 'Notion の記事一覧を最後まで取得できませんでした。'
const SCHEMA = '記事管理の列名・種類または日付を確認してください。'

export class NotionError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'NotionError'
    this.status = status
  }
}

export type Item = Record<string, unknown>

export function object(value: unknown): Item {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new NotionError(SCHEMA)
  return value as Item
}

export function asString(value: unknown): string {
  if (typeof value !== 'string') throw new NotionError(SCHEMA)
  return value
}

export function uuid(value: unknown) {
  const id = asString(value).toLowerCase()
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return id
  if (/^[0-9a-f]{32}$/.test(id))
    return id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
  throw new NotionError('Notion の ID の形式が正しくありません。')
}

export function requireSourceId(value: string | undefined) {
  if (!value) throw new NotionError('NOTION_DATA_SOURCE_ID を設定してください。')
  return uuid(value)
}

function plainText(value: unknown): string {
  if (!Array.isArray(value)) throw new NotionError(SCHEMA)
  return value
    .map((span) => asString(object(span).plain_text))
    .join('')
    .trim()
}

function selected(property: unknown) {
  const { select } = object(property)
  return select === null ? '' : asString(object(select).name)
}

function dayInJapan(value: unknown) {
  const raw = asString(value)
  const day = raw.slice(0, 10)
  const utc = new Date(day)
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(raw) ||
    !Number.isFinite(+utc) ||
    utc.toISOString().slice(0, 10) !== day
  )
    throw new NotionError(SCHEMA)
  if (raw === day) return day
  const instant = Date.parse(raw)
  if (!Number.isFinite(instant)) throw new NotionError(SCHEMA)
  if (!/(Z|[+-]\d\d:\d\d)$/.test(raw)) return day
  return new Date(instant + 9 * 3600_000).toISOString().slice(0, 10)
}

function editionId(property: unknown) {
  const { relation, has_more } = object(property)
  if (!Array.isArray(relation)) throw new NotionError(SCHEMA)
  if (has_more || relation.length > 1)
    throw new NotionError('日本語版・英語版はそれぞれ1ページまで指定できます。')
  return relation.length ? uuid(object(relation[0]).id) : null
}

function checkSlug(slug: string) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 96)
    throw new NotionError('URL名は半角英小文字・数字・単語間のハイフンで96文字以内にしてください。')
}

function metadata(page: Item) {
  const props = object(page.properties)
  const type = selected(props['種類']) || 'ブログ'
  if (type !== '研究メモ' && type !== 'ブログ') throw new NotionError(SCHEMA)
  const { date } = object(props['掲載日'])
  return {
    kind: type === '研究メモ' ? 'notes' : 'blog',
    topic: selected(props['テーマ']) || '未分類',
    date: dayInJapan(date === null ? page.created_time : object(date).start),
  } as const
}

function titleOf(page: Item) {
  const props = object(page.properties)
  return plainText(object(props['タイトル']).title)
}

// The existing database remains readable before its URL records are installed.
function legacyEdition(id: string, page: Item): Row {
  const props = object(page.properties)
  const lang = selected(props['言語']).toLowerCase() || 'ja'
  if (lang !== 'ja' && lang !== 'en') throw new NotionError(SCHEMA)
  return {
    lang,
    id,
    ...metadata(page),
    title: titleOf(page),
    slug: plainText(object(props['URL名']).rich_text),
    edited: asString(page.last_edited_time),
  }
}

// Resolve relations only after pagination. Never fetch a body just because its ID
// appears in a relation: the same database must also return it as published.
function resolveEditions(articles: Map<string, Item>, published: Map<string, Item>): Row[] {
  const slugs = new Set<string>()
  const linked = new Set<string>()
  const rows: Row[] = []
  for (const [articleId, page] of articles) {
    const props = object(page.properties)
    const slug = titleOf(page)
    const ja = editionId(props['日本語版'])
    const en = editionId(props['英語版'])
    if (!slug && !ja && !en) continue
    checkSlug(slug)
    if (slugs.has(slug)) throw new NotionError('URL管理でURL名が重複しています。')
    slugs.add(slug)
    const shared = metadata(page)
    for (const [lang, id] of [
      ['ja', ja],
      ['en', en],
    ] as const) {
      if (!id) continue
      if (articles.has(id) || linked.has(id))
        throw new NotionError('各言語版には別々の本文ページを一度だけ指定してください。')
      linked.add(id)
      const edition = published.get(id)
      if (!edition) continue
      rows.push({
        lang,
        id,
        articleId,
        ...shared,
        title: titleOf(edition),
        slug,
        edited: asString(edition.last_edited_time),
      })
    }
  }
  if (published.size !== rows.length)
    throw new NotionError(
      'URL管理に紐付いていない掲載中の本文があります。紐付けるか、下書きに戻してください。',
    )
  return rows
}

export async function publishedRows(
  request: (path: string, payload?: Item) => Promise<Item>,
  dataSourceId: string,
): Promise<Row[]> {
  const source = '/data_sources/' + uuid(dataSourceId)
  const columns = object((await request(source)).properties)
  const relational = relationFields.some((field) => field in columns)
  const fields = [...sharedFields, ...(relational ? relationFields : legacyFields)]
  if (fields.some((field) => !(field in columns))) throw new NotionError(SCHEMA)
  const params = new URLSearchParams(fields.map((field) => ['filter_properties', field]))
  const query = source + '/query?' + params.toString()
  const listed = { property: '状態', select: { equals: '掲載中' } }
  const payload: Item = {
    filter: relational
      ? { or: [{ property: 'URL管理', checkbox: { equals: true } }, listed] }
      : listed,
    page_size: 100,
  }
  const seen = new Set<string>()
  const articles = new Map<string, Item>()
  const published = new Map<string, Item>()
  for (;;) {
    const page = await request(query, payload)
    if (page.request_status && object(page.request_status).type === 'incomplete') {
      throw new NotionError('Notion の取得上限を超えたため、記事一覧を同期できません。')
    }
    if (!Array.isArray(page.results) || typeof page.has_more !== 'boolean')
      throw new NotionError(SCHEMA)
    for (const value of page.results) {
      const entry = object(value)
      if (entry.in_trash || entry.archived) continue
      const props = object(entry.properties)
      const id = uuid(entry.id)
      const parent = relational && object(props['URL管理']).checkbox
      if (typeof parent !== 'boolean') throw new NotionError(SCHEMA)
      if (articles.has(id) || published.has(id)) throw new NotionError(INCOMPLETE_LIST)
      if (parent) articles.set(id, entry)
      else if (selected(props['状態']) === '掲載中') published.set(id, entry)
    }
    if (!page.has_more) {
      if (page.next_cursor != null) throw new NotionError(INCOMPLETE_LIST)
      if (!relational) return Array.from(published, ([id, page]) => legacyEdition(id, page))
      return resolveEditions(articles, published)
    }
    const cursor = asString(page.next_cursor)
    if (!cursor || seen.has(cursor)) throw new NotionError(INCOMPLETE_LIST)
    seen.add(cursor)
    payload.start_cursor = cursor
  }
}

export function pageKey(id: string) {
  const key = id.replaceAll('-', '').toLowerCase()
  if (!/^[a-f0-9]{32}$/.test(key)) throw new NotionError('ページの ID が不正です。')
  return key
}

export function normalize(rows: Row[]): Row[] {
  const owners = new Map<string, string>()
  const paths = new Set<string>()
  const seen = new Set<string>()
  return rows
    .map((row) => {
      const key = pageKey(row.id)
      const slug = row.slug || key
      const path = row.lang + '/' + row.kind + '/' + slug
      if (row.lang !== 'ja' && row.lang !== 'en')
        throw new NotionError('記事の言語を確認してください。')
      if (
        !['notes', 'blog'].includes(row.kind) ||
        !row.title.trim() ||
        !/^\d{4}-\d{2}-\d{2}$/.test(row.date)
      )
        throw new NotionError('掲載中の記事の種類・タイトル・掲載日を確認してください。')
      checkSlug(slug)
      const owner = row.kind + '/' + (row.articleId ? pageKey(row.articleId) : 'legacy')
      if (owners.has(slug) && owners.get(slug) !== owner)
        throw new NotionError('別の記事でURL名が重複しています。')
      owners.set(slug, owner)
      if (paths.has(path) || seen.has(key))
        throw new NotionError('記事の ID または同じ種類・言語の中で URL名 が重複しています。')
      paths.add(path)
      seen.add(key)
      return { ...row, slug }
    })
    .sort((a, b) => b.date.localeCompare(a.date, 'en') || a.id.localeCompare(b.id, 'en'))
}

export function fingerprint(rows: Row[]) {
  return createHash('sha256')
    .update(
      JSON.stringify(normalize(rows), [
        'lang',
        'id',
        'articleId',
        'kind',
        'topic',
        'title',
        'slug',
        'date',
        'edited',
      ]),
    )
    .digest('hex')
}
