import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ArticleError, imageSources, renderBlocks } from '../src/lib/render.ts'

const image = 'https://example.org/graph.png?token=A&format=png'
const local = '/notes/demo/image-1.png'
const page = '01234567-89ab-4def-9012-3456789abcde'
const notion = 'https://www.notion.so/Article-' + page + '?s=copy'
const links = { [page.replaceAll('-', '')]: '/notes/demo/' }
function render(
  markdown: string,
  images: Record<string, string> = { [image]: local },
  pages: Record<string, string> = links,
) {
  return renderBlocks(markdown, images, pages)
    .flatMap((block) => (block.type === 'html' ? [block.html] : []))
    .join('')
}
const fence = (language: string, body: string) => ['```' + language, body, '```'].join('\n')

await test('Notion prose, code, table, emphasis and citation', () => {
  const html = render(
    '## 結果\n\n<b>強調</b>と**説明**[^https://example.org]\n\n| A | B |\n|---|---|\n| 2 | 4 |\n\n`<code>`',
  )
  assert.match(html, /<h2>結果<\/h2>/)
  assert.match(html, /<b>強調<\/b>と<strong>説明<\/strong>/)
  assert.ok(html.includes('<div class="table-scroll"><table>'))
  assert.ok(html.includes('</table></div>'))
  assert.match(html, /<td>2<\/td>/)
  assert.match(html, /<code>&lt;code&gt;<\/code>/)
  assert.match(html, /<a href="#cite-1">/)
  assert.match(html, /<li id="cite-1"><a href="https:\/\/example.org">/)
})

await test('KaTeX handles inline, block and XML expressions without losing backslashes', () => {
  const html = render(
    '文中 $x^2$ と `$y$`\n\n$$\nx_{t+1} = x_t\n$$\n\n<equation color="gray">\n\\{x &lt; y\\}\n</equation>\n\n$$z$$',
  )
  assert.equal(html.match(/<math /g)?.length, 4)
  assert.equal(html.match(/class="katex-display"/g)?.length, 3)
  assert.match(html, /<code>\$y\$<\/code>/)
  assert.ok(html.includes('\\{x &lt; y\\}'))
})

await test('Markdown and Notion attachments resolve to local image paths only', () => {
  const ref = 'notion-file-block://123/456?space_id=7&name=plot.png'
  const markdown = `![図](${image.replace('&', '&amp;')})\n\n<image source="${ref}">\n結果 &lt;例&gt;\n</image>\n\n![再掲](${image})`
  assert.deepEqual(imageSources(markdown), [image, ref])
  const html = render(markdown, { [image]: local, [ref]: local }, {})
  assert.equal(html.match(/<figure>/g)?.length, 3)
  assert.ok(html.includes(`src="${local}"`))
  assert.match(html, /<figcaption>結果 &lt;例&gt;<\/figcaption>/)
  assert.doesNotMatch(html, /notion-file|example\.org|token=/)
  assert.deepEqual(imageSources(`<image source="${ref}">\n\n</image>`), [ref])
})

await test('Notion links point only to included pages', () => {
  const markdown = `[関連記事](${notion}) と <mention url="https://app.notion.com/p/${page.replaceAll('-', '')}">結果</mention>`
  assert.equal(render(markdown).match(/href="\/notes\/demo\/"/g)?.length, 2)
  assert.equal(render(markdown, {}, {}).trim(), '<p>関連記事 と 結果</p>')
  assert.match(
    render('<bookmark source="https://example.org">参考</bookmark>'),
    /<a href="https:\/\/example.org">参考<\/a>/,
  )
})

await test('preserves numbered figures and equations, including forward references', () => {
  const eq = fence('text', '%%quarto\n\n$$\nx^2\n$$ {#eq-test}')
  const html = render(`@eq-test と @fig-plot\n\n${eq}\n\n![曲線 {#fig-plot}](${image})`)
  assert.match(html, /href="#eq-test">式 1/)
  assert.match(html, /id="eq-test"/)
  assert.match(html, /href="#fig-plot">図 1/)
  assert.match(html, /<figure id="fig-plot">/)
  assert.throws(() => render(eq + '\n\n' + eq), /重複/)
})

await test('English references and links to Japanese editions use the published paths', () => {
  const eq = fence('text', '%%quarto\n\n$$\nx^2\n$$ {#eq-test}')
  const markdown = `[Source](${notion}) @eq-test and @fig-plot\n\n${eq}\n\n![Curve {#fig-plot}](${image})`
  const [block] = renderBlocks(
    markdown,
    { [image]: local },
    { [page.replaceAll('-', '')]: '/ja/notes/demo/' },
    'en',
  )
  assert(block.type === 'html')
  assert.match(block.html, /href="#eq-test">Equation 1/)
  assert.match(block.html, /href="#fig-plot">Figure 1/)
  assert.match(block.html, /<figcaption>Figure 1\. Curve/)
  assert.match(block.html, /href="\/ja\/notes\/demo\/"/)
})

await test('code examples never become HTML, math or downloadable images', () => {
  const code = fence('python', `print("![a](${image})")\n<script>foo</script>\n$x$`)
  assert.deepEqual(imageSources(code), [])
  assert.equal(render(code), '')
  assert.deepEqual(
    renderBlocks(code, {}, {}).map((block) => block.type),
    ['code'],
  )
})

await test('code and Mermaid islands preserve order, escaped text, and shared references', () => {
  const markdown = [
    '@eq-loss[^https://example.org/a]',
    fence('python', 'print("</script>")'),
    fence('mermaid', 'flowchart LR\n  A --> B'),
    '$$x^2$$ {#eq-loss}',
    '結論[^https://example.org/b]',
  ].join('\n\n')
  const blocks = renderBlocks(markdown, {}, {})
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['html', 'code', 'mermaid', 'html'],
  )
  assert.deepEqual(blocks[1], { type: 'code', language: 'python', source: 'print("</script>")\n' })
  assert.deepEqual(blocks[2], { type: 'mermaid', source: 'flowchart LR\n  A --> B\n' })
  const html = blocks.flatMap((b) => (b.type === 'html' ? [b.html] : [])).join('')
  assert.doesNotMatch(html, /<script|<\/script|<pre/)
  assert.match(html, /href="#eq-loss">式 1/)
  assert.match(html, /id="eq-loss"/)
  assert.match(html, /id="cite-1"/)
  assert.match(html, /id="cite-2"/)
  assert.equal(html.match(/<ol class="references">/g)?.length, 1)
})

await test('quoted code does not split the surrounding HTML, malformed fences fail', () => {
  const quote = '> 説明\n>\n> ~~~py\n> print(1)\n> ~~~'
  assert.deepEqual(renderBlocks(quote, {}, {}), [{ type: 'html', html: render(quote) }])
  assert.match(render(quote), /<blockquote>[\s\S]*<pre>[\s\S]*<\/blockquote>/)
  assert.throws(() => renderBlocks('~~~py\nprint(1)~~~', {}, {}), ArticleError)
  assert.throws(() => renderBlocks(fence('mermaid', 'click A href x'), {}, {}), ArticleError)
})

await test('an inline numbered image has an actual anchor', () => {
  const html = render(`本文 ![例 {#fig-step}](${image}) は @fig-step です。`)
  assert.match(html, /id="fig-step"/)
  assert.match(html, /href="#fig-step">図 1/)
})

await test('auto-labelled Notion links never leave the private URL in visible text', () => {
  const input = `<${notion}> [${notion}](${notion})`
  assert.doesNotMatch(render(input, {}, {}), /notion\.so|href=/)
  assert.doesNotMatch(render(input), /notion\.so/)
  assert.equal(render(input).match(/href="\/notes\/demo\/"/g)?.length, 2)
})

await test('unsafe links, remote image output, unsupported blocks and invalid formulas fail closed', () => {
  for (const body of [
    '<script>alert(1)</script>',
    '<unknown />',
    '[a](../source)',
    '[a](javascript:alert(1))',
    '[a](//example.org)',
    '![a](file:///tmp/test)',
    '![remote](https://example.org/remote)',
    '![broken](https://example.org',
    '$\\input{source}$',
    '$\\htmlStyle{color:red}{x}$',
    '$$\nx',
    '$\\unknownmacro{1}$',
    '```python\nprint(1)',
    fence('text', '%%quarto\n---\nexecute: true'),
    fence('mermaid', '%%{init: {}}%%'),
    fence('mermaid', 'click A href x'),
    fence('mermaid', 'A --> B[<script>]'),
  ])
    assert.throws(() => render(body), body)
  assert.throws(() => imageSources('![bad](http://local.invalid/picture)'))
  assert.throws(() => render(`![](${image})`, { [image]: '//attacker.example/a.png' }, {}))
})
