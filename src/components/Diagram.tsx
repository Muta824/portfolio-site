import { useEffect, useRef } from 'react'

interface Props {
  id: string
  source: string
}

export default function Diagram({ id, source }: Props) {
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const target = container.current
    if (!target) return
    let active = true
    async function draw() {
      const { default: mermaid } = await import('mermaid')
      if (!active) return
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        htmlLabels: false,
        suppressErrorRendering: true,
      })
      const { svg } = await mermaid.render(id, source)
      if (!active) return
      const xml = new DOMParser().parseFromString(svg, 'image/svg+xml')
      const drawing = xml.documentElement
      if (
        drawing.localName !== 'svg' ||
        drawing.querySelector('script,image,iframe,a,foreignObject')
      )
        return
      target?.replaceChildren(document.importNode(drawing, true))
    }
    // Keep the server-rendered source readable if JavaScript or the diagram fails.
    void draw().catch(() => {
      console.warn('Mermaid の図を表示できませんでした。')
    })
    return () => {
      active = false
    }
  }, [id, source])

  return (
    <div className="mermaid">
      <div ref={container} />
      <pre>{source}</pre>
    </div>
  )
}
