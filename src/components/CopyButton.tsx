import { useEffect, useState } from 'react'
import type { Language } from '../lib/types'

export default function CopyButton({ source, lang }: { source: string; lang: Language }) {
  const en = lang === 'en'
  const label = en ? 'Copy code' : 'コードをコピー'
  const [message, setMessage] = useState('')

  useEffect(() => {
    if (!message) return
    const timeout = window.setTimeout(() => setMessage(''), 2200)
    return () => window.clearTimeout(timeout)
  }, [message])

  async function copy() {
    try {
      await navigator.clipboard.writeText(source)
      setMessage(en ? 'Copied' : 'コピーしました')
    } catch {
      setMessage(en ? 'Copy failed' : 'コピーできませんでした')
    }
  }

  return (
    <button
      className="copy-code"
      type="button"
      onClick={() => void copy()}
      title={label}
      aria-label={label}
    >
      <span role="status">{message}</span>
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        aria-hidden="true"
      >
        <rect x="4" y="4" width="10" height="11" rx="1.5" />
        <path d="M2 12V2.5A1.5 1.5 0 0 1 3.5 1H12" />
      </svg>
    </button>
  )
}
