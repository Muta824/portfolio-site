import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { articlePath } from './paths'
import type { Language, Post } from './types'

// This server-only module runs once per Astro build, after the private snapshot is prepared.
const input = process.env.PORTFOLIO_INPUT
if (!input) throw new Error('記事の入力がありません。npm run build を使用してください。')
export const posts = JSON.parse(
  readFileSync(resolve(input, 'posts.json'), 'utf8'),
) as readonly Post[]
const paths = new Set(posts.map((post) => articlePath(post)))

export function translationPath(post: Post) {
  const path = articlePath(post, post.lang === 'en' ? 'ja' : 'en')
  return paths.has(path) ? path : undefined
}

export function postsFor(lang: Language) {
  return posts.filter((post) => post.lang === lang)
}
