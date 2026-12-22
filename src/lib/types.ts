export type Language = 'en' | 'ja'

export interface Row {
  lang: Language
  id: string
  /** Shared URL record. Older local snapshots only have the edition ID. */
  articleId?: string
  kind: 'notes' | 'blog'
  title: string
  topic: string
  date: string
  slug: string
  edited: string
}
export type ArticleBlock =
  | { type: 'html'; html: string }
  | { type: 'code'; language: string; source: string }
  | { type: 'mermaid'; source: string }

export interface Post extends Row {
  blocks: ArticleBlock[]
}
