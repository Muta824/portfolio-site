import { CACHE, current, sync, type Source } from './site.ts'
import { Notion, NotionError } from './notion.ts'

export class LocalSync {
  #client: Source | null = null
  #pending = false
  #running = false
  #error = ''
  #checked: string | null = null

  constructor(
    readonly cache = CACHE,
    private readonly factory: (token: string) => Source = (t) => new Notion(t),
  ) {}

  status() {
    const m = current(this.cache)
    return {
      connected: this.#client !== null,
      running: this.#running,
      checked: this.#checked,
      error: this.#error,
      source: m?.source ?? 'none',
      count: m?.count ?? 0,
      updated: m?.updated ?? null,
    }
  }

  connect(token?: string) {
    this.#client = null
    this.#error = ''
    this.#checked = null
    if (token === undefined) return
    try {
      this.#client = this.factory(token)
    } catch {
      this.#error = '読み取り用トークンとデータソース ID を確認してください。'
      return
    }
    void this.refresh(true)
  }

  async refresh(force = false) {
    const client = this.#client
    if (!client) return
    if (this.#running) {
      this.#pending ||= force
      return
    }
    this.#running = true
    try {
      await sync(client, 'api', force, () => this.#client === client, this.cache)
      if (client === this.#client) this.#error = ''
    } catch (e) {
      if (this.#client !== client) return
      this.#error =
        e instanceof NotionError
          ? e.message
          : '同期に失敗しました。接続と空き容量を確認してください。'
      if (e instanceof NotionError && [401, 403, 404].includes(e.status ?? 0)) this.#client = null
    } finally {
      if (client === this.#client) this.#checked = new Date().toISOString()
      this.#running = false
      if (this.#pending) {
        this.#pending = false
        void this.refresh(true)
      }
    }
  }
}
