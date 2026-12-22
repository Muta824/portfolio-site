import type { Language } from './types'

export const sections = {
  en: [
    { kind: 'notes', title: 'Research Notes' },
    { kind: 'blog', title: 'Blog' },
  ],
  ja: [
    { kind: 'notes', title: '研究メモ' },
    { kind: 'blog', title: 'ブログ' },
  ],
} as const

const topics = new Map([
  ['最適化', 'Optimization'],
  ['確率・統計', 'Probability & Statistics'],
  ['機械学習', 'Machine Learning'],
  ['数値計算', 'Numerical Methods'],
  ['開発', 'Development'],
  ['読書', 'Reading'],
  ['可視化', 'Visualization'],
  ['未分類', 'Uncategorized'],
])

export function topicName(topic: string, lang: Language) {
  return lang === 'en' ? (topics.get(topic) ?? topic) : topic
}
