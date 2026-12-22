import MarkdownIt from 'markdown-it'

export class ArticleError extends Error {}

// Treat Notion markup as data. Only emit HTML from the rules below and markdown-it.
export const md = new MarkdownIt({ html: false, linkify: false })
// Preserve TeX escapes (e.g. \\ and \{) while decoding XML character references.
const decodeEntities = (s: string) =>
  s.replace(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/gi, md.utils.unescapeAll)
export const figureLabel = /\s*\{#(fig-[a-z][a-z0-9-]*)\}\s*$/
const equationEnd = /^\$\$(?:\s*\{#(eq-[a-z][a-z0-9-]*)\})?$/

// Reject dangerous protocols explicitly instead of displaying a broken Markdown link as text.
md.validateLink = (url) => {
  if (/^(?:javascript|data|vbscript|file):/i.test(url.trim()))
    throw new ArticleError('未対応の URL です。')
  return true
}

// Blank lines in XML captions must not split the opening and closing tags across paragraphs.
md.block.ruler.before(
  'fence',
  'notion_media',
  (state, start, end, silent) => {
    const line = (n: number) => state.src.slice(state.bMarks[n], state.eMarks[n]).trim()
    const opening = line(start).match(/^<(image|equation)\b[^>]*(?<!\/)>$/)
    if (!opening) return false
    if (silent) return true
    let close = start + 1
    while (close < end && !line(close).endsWith(`</${opening[1]}>`)) close++
    if (close >= end) throw new ArticleError(`Notion の <${opening[1]}> が閉じていません。`)
    state.push('paragraph_open', 'p', 1)
    const inline = state.push('inline', '', 0)
    inline.children = []
    inline.content = state.getLines(start, close + 1, state.blkIndent, false).trim()
    state.push('paragraph_close', 'p', -1)
    state.line = close + 1
    return true
  },
  { alt: ['paragraph'] },
)

// Notion sends block math on separate lines. Accept the compact form as well.
md.block.ruler.before(
  'fence',
  'display_math',
  (state, start, end, silent) => {
    const line = (n: number) => state.src.slice(state.bMarks[n], state.eMarks[n]).trim()
    const first = line(start)
    const compact = first.match(/^\$\$(.+?)\$\$(?:\s*\{#(eq-[a-z][a-z0-9-]*)\})?$/)
    if (first !== '$$' && !compact) return false
    if (silent) return true
    const token = state.push('equation', '', 0)
    if (compact) {
      token.content = compact[1]
      token.info = compact[2] ?? ''
      state.line = start + 1
    } else {
      let close = start + 1
      while (close < end && !equationEnd.test(line(close))) close++
      if (close >= end) throw new ArticleError('数式ブロックが閉じていません。')
      token.content = state.getLines(start + 1, close, state.blkIndent, false)
      token.info = line(close).match(equationEnd)?.[1] ?? ''
      state.line = close + 1
    }
    return true
  },
  { alt: ['paragraph'] },
)

md.inline.ruler.before('text', 'notion', (state, silent) => {
  const char = state.src[state.pos]
  if (!['$', '<', '[', '@'].includes(char)) return false
  const rest = state.src.slice(state.pos, state.posMax)
  const consume = (match: RegExpMatchArray, emit: () => void) => {
    if (!silent) emit()
    state.pos += match[0].length
    return true
  }
  if (char === '$') {
    const expr = rest.match(/^\$((?:\\[^\n]|[^$\\\n])+)\$/)
    if (expr)
      return consume(expr, () => {
        state.push('math', '', 0).content = expr[1]
      })
  }
  if (char === '@') {
    const ref = rest.match(/^@((?:eq|fig)-[a-z][a-z0-9-]*)/)
    if (ref)
      return consume(ref, () => {
        state.push('ref', '', 0).content = ref[1]
      })
  }
  if (char === '[') {
    const cite = rest.match(/^\[\^(https:\/\/[^\]\s]+)\]/)
    if (cite)
      return consume(cite, () => {
        state.push('citation', '', 0).content = decodeEntities(cite[1])
      })
  }
  if (char !== '<') return false
  const tag = rest.match(
    /^<(image|equation|mention|bookmark|date)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/,
  )
  if (tag)
    return consume(tag, () => {
      const [, kind, attributes, caption = ''] = tag
      const attrs = Object.fromEntries(
        Array.from(attributes.matchAll(/([\w-]+)="([^"]*)"/g), ([, key, value]) => [
          key,
          decodeEntities(value),
        ]),
      )
      const label = decodeEntities(caption.trim())
      const url = attrs.source || attrs.url || ''
      if (kind === 'image') {
        const image = state.push('image', 'img', 0)
        image.content = label
        image.attrSet('src', url)
      } else if (kind === 'equation') {
        state.push('equation', '', 0).content = label
      } else if (kind === 'date') {
        state.push('text', '', 0).content = attrs.start || ''
      } else if (/^https?:\/\//i.test(url)) {
        state.push('link_open', 'a', 1).attrSet('href', url)
        state.push('text', '', 0).content = label || '関連ページ'
        state.push('link_close', 'a', -1)
      } else {
        state.push('text', '', 0).content = label
      }
    })
  const fmt = rest.match(/^<(\/?)(b|i|u|s|span|p)\b[^>]*>/)
  if (fmt)
    return consume(fmt, () => {
      const [, slash, name] = fmt
      if (name !== 'p' && name !== 'span') state.push('format', name, slash ? -1 : 1)
    })
  const unknown = rest.match(/^<\/?([a-zA-Z][\w-]*)(?:\s|\/?>)/)
  if (unknown) throw new ArticleError(`未対応のブロック <${unknown[1]}> があります。`)
  return false
})

// Inspect parsed tokens so code samples stay literal, even when they contain Markdown.
export function parse(markdown: string) {
  if (markdown.includes('\0')) throw new ArticleError('原稿に制御文字があります。')
  const tokens = md.parse(markdown, {})
  const parts = tokens.flatMap((token) => token.children ?? [token])
  const lines = markdown.split(/\r\n?|\n/)
  for (const token of parts) {
    if (token.type === 'text' && /!\[[^\]\n]*\]\(/.test(token.content))
      throw new ArticleError('画像の記法を確認してください。')
    if (token.type !== 'fence') continue
    if (token.map) {
      const [start, end] = token.map
      const closing = lines[end - 1].trim().replace(/^(?:>\s*)+/, '')
      if (end - start < 2 || !closing.startsWith(token.markup) || !/^(?:~+|`+)$/.test(closing)) {
        throw new ArticleError('コードブロックが閉じていません。')
      }
    }
    if (token.content.trimStart().split('\n', 1)[0].trimEnd() === '%%quarto') {
      const lines = token.content.trim().split('\n')
      const close = lines.pop()?.trim().match(equationEnd)
      const body = lines.slice(1).join('\n').trim()
      if (!close || !body.startsWith('$$\n'))
        throw new ArticleError('%%quarto は番号付き数式に使用できます。')
      token.type = 'equation'
      token.content = body.slice(3)
      token.info = close[1] ?? ''
    } else if (token.info.trim().toLowerCase() === 'mermaid') {
      if (
        /^\s*---|%%\s*\{|<[/!a-z]|(?:javascript|data|https?):|\b(?:click|href|classdef|style|linkstyle|img)\b|url\s*\(/im.test(
          token.content,
        )
      ) {
        throw new ArticleError('Mermaid の外部参照、スタイル、設定、HTML は使用できません。')
      }
      token.type = 'diagram'
    }
  }
  return { tokens, parts }
}
