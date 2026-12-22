import type { Env, RendererRule, Token } from 'markdown-it'
import katex from 'katex'
import type { ArticleBlock, Language } from './types.ts'
import { ArticleError, figureLabel, md, parse } from './notion-markdown.ts'

export { ArticleError }
type Lookup = Record<string, string>
const escape = md.utils.escapeHtml

function linkTarget(raw: string, links: Lookup): string | undefined {
  if (raw.startsWith('#')) return raw
  if (!/^(?:https?:\/\/|mailto:)/i.test(raw) || /[\s\\\p{Cc}]/u.test(raw)) {
    throw new ArticleError('記事のリンクは https、http、mailto、ページ内リンクが使えます。')
  }
  const url = URL.parse(raw)
  if (!url || url.username || url.password)
    throw new ArticleError('リンクの形式を確認してください。')
  if (/(^|\.)notion\.(?:so|site|com)$/i.test(url.hostname)) {
    const id = url.pathname
      .replaceAll('-', '')
      .match(/([a-f0-9]{32})\/?$/i)?.[1]
      ?.toLowerCase()
    const local = id && links[id]
    if (!local) return // Do not expose the URL of an unpublished page.
    if (!/^\/(?:ja\/)?(notes|blog)\/[a-z0-9-]+\/$/.test(local))
      throw new ArticleError('記事のリンク先が不正です。')
    return local
  }
  return raw
}

export function imageSources(markdown: string): string[] {
  const urls = new Set<string>()
  for (const token of parse(markdown).parts) {
    if (token.type !== 'image') continue
    const src = String(token.attrGet('src') ?? '')
    if (!/^(?:https|notion-file-block):\/\//.test(src))
      throw new ArticleError('画像は Notion または HTTPS を使用してください。')
    urls.add(src)
  }
  return [...urls]
}

function math(expression: string, displayMode: boolean): string {
  if (
    !expression.trim() ||
    /\\(?:input|include|openin|openout|write|read|usepackage|newcommand|def|require|html|href|url|class|style|csname|catcode|special|directlua|immediate)/i.test(
      expression,
    )
  ) {
    throw new ArticleError('数式に未対応の命令があります。')
  }
  try {
    return katex.renderToString(expression, {
      displayMode,
      throwOnError: true,
      trust: false,
      maxSize: 20,
      maxExpand: 1000,
      strict: 'ignore',
    })
  } catch {
    throw new ArticleError('数式を KaTeX で表示できません。数式の記法を確認してください。')
  }
}

interface Context extends Env {
  lang: Language
  images: Lookup
  links: Lookup
  labels: Map<string, number>
  citations: string[]
}

function withContext(render: (token: Token, ctx: Context) => string): RendererRule {
  return (tokens, i, _opts, env) => render(tokens[i], env as Context)
}

md.renderer.rules.math = (ts, i) => math(ts[i].content, false)
md.renderer.rules.table_open = () => '<div class="table-scroll"><table>\n'
md.renderer.rules.table_close = () => '</table></div>\n'
md.renderer.rules.equation = withContext(({ content, info }, env) => {
  const formula = math(content, true)
  if (!info) return formula
  return `<span class="equation" id="${info}">${formula}<span class="equation-number">(${env.labels.get(info)})</span></span>`
})
md.renderer.rules.ref = withContext(({ content: id }, env) => {
  const n = env.labels.get(id)
  if (!n) return '@' + id
  const label = id.startsWith('fig-')
    ? env.lang === 'en'
      ? 'Figure'
      : '図'
    : env.lang === 'en'
      ? 'Equation'
      : '式'
  return `<a href="#${id}">${label} ${n}</a>`
})
md.renderer.rules.image = withContext((token, env) => {
  const src = env.images[token.attrGet('src') ?? '']
  if (!src || !/^\/(?:[a-zA-Z0-9_-]+\/)+[a-zA-Z0-9_-]+\.(?:png|jpe?g|gif|webp)$/i.test(src)) {
    throw new ArticleError('画像のローカル保存先を確認してください。')
  }
  const id = token.content.match(figureLabel)?.[1]
  const caption = escape(token.content.replace(figureLabel, ''))
  const img = `<img src="${src}" alt="${caption}" loading="lazy">`
  if (!token.block) return id ? `<span id="${id}">${img}</span>` : img
  const label = id
    ? env.lang === 'en'
      ? `Figure ${env.labels.get(id)}. `
      : `図 ${env.labels.get(id)}\u3000`
    : ''
  return `<figure${id ? ` id="${id}"` : ''}>${img}${caption || id ? `<figcaption>${label}${caption}</figcaption>` : ''}</figure>\n`
})
md.renderer.rules.diagram = (ts, i) => `<pre class="mermaid">${escape(ts[i].content)}</pre>\n`
md.renderer.rules.citation = withContext(({ content }, env) => {
  const target = linkTarget(content, env.links)
  if (!target) return ''
  const n = env.citations.push(target)
  return `<sup><a href="#cite-${n}">[${n}]</a></sup>`
})

function prepare(markdown: string, images: Lookup, links: Lookup, lang: Language) {
  const { tokens, parts } = parse(markdown)
  const env: Context = { lang, images, links, labels: new Map(), citations: [] }
  const numbers = { image: 0, equation: 0 }
  const openLinks: boolean[] = []
  for (let i = 1; i < tokens.length - 1; i++) {
    const children = tokens[i].children
    if (
      children?.length === 1 &&
      children[0].type === 'image' &&
      tokens[i - 1].type === 'paragraph_open' &&
      tokens[i + 1].type === 'paragraph_close'
    ) {
      tokens[i - 1].hidden = true
      tokens[i + 1].hidden = true
      children[0].block = true
    }
  }
  for (const [index, token] of parts.entries()) {
    if (token.type === 'image' || token.type === 'equation') {
      const id = token.type === 'image' ? token.content.match(figureLabel)?.[1] : token.info
      if (!id) continue
      if (env.labels.has(id)) throw new ArticleError('図や数式のラベルが重複しています。')
      env.labels.set(id, ++numbers[token.type])
    } else if (token.type === 'link_open') {
      const raw = String(token.attrGet('href') ?? '')
      const target = linkTarget(raw, links)
      // Markdown autolinks repeat the original URL as visible text. Hiding the anchor
      // alone would still expose a private page ID, even when the target is a draft.
      const label = parts[index + 1]
      if (
        target !== raw &&
        label?.type === 'text' &&
        (token.info === 'auto' || label.content === raw)
      ) {
        label.content = target ?? (lang === 'en' ? 'Related page' : '関連ページ')
      }
      if (target) token.attrSet('href', target)
      token.hidden = !target
      openLinks.push(token.hidden)
    } else if (token.type === 'link_close') {
      token.hidden = openLinks.pop() ?? false
    }
  }
  return { tokens, env }
}

function references(env: Context) {
  if (!env.citations.length) return ''
  const notes = env.citations.map(
    (url, i) => `<li id="cite-${i + 1}"><a href="${escape(url)}">${escape(url)}</a></li>`,
  )
  return `<ol class="references">${notes.join('')}</ol>`
}

// Split on top-level Markdown tokens only. Lists and quotes stay intact and
// every HTML fragment has balanced tags. All blocks share one reference index.
export function renderBlocks(
  markdown: string,
  images: Lookup,
  links: Lookup,
  lang: Language = 'ja',
): ArticleBlock[] {
  const { tokens, env } = prepare(markdown, images, links, lang)
  const blocks: ArticleBlock[] = []
  let start = 0
  function flush(end: number, last = false) {
    const html =
      md.renderer.render(tokens.slice(start, end), md.options, env) + (last ? references(env) : '')
    if (html) blocks.push({ type: 'html', html })
  }
  for (const [index, token] of tokens.entries()) {
    if (token.level !== 0 || (token.type !== 'fence' && token.type !== 'diagram')) continue
    flush(index)
    if (token.type === 'diagram') blocks.push({ type: 'mermaid', source: token.content })
    else {
      const language = token.info.trim().split(/\s+/, 1)[0]
      blocks.push({
        type: 'code',
        language: /^[\w+#.-]+$/.test(language) ? language : '',
        source: token.content,
      })
    }
    start = index + 1
  }
  flush(tokens.length, true)
  return blocks
}
