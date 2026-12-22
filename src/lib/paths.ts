import type { Language, Row } from './types.ts'

export const languages = ['en', 'ja'] as const

export function homePath(lang: Language) {
  return lang === 'en' ? '/' : '/ja/'
}

export function archivePath(lang: Language, kind: Row['kind']) {
  return homePath(lang) + kind + '/'
}

export function articlePath(post: Row, lang = post.lang) {
  return archivePath(lang, post.kind) + post.slug + '/'
}
