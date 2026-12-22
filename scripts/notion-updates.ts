import type { DurableObjectState } from '@cloudflare/workers-types'
import { rebuildIfChanged, type BuildEnv } from './rebuild.ts'

export type Message = { verification: string } | { id: string; editedPage: string | null }

// One private object per site. Only webhook deliveries set alarms.
export class NotionUpdates {
  private readonly storage
  private readonly env: BuildEnv

  constructor(ctx: DurableObjectState, env: BuildEnv) {
    this.storage = ctx.storage
    this.env = env
    const sql = this.storage.sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS setup (id INTEGER PRIMARY KEY, token TEXT, expires INTEGER)',
    )
    sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE, received INTEGER,
      edited_page TEXT, pending INTEGER DEFAULT 1
    )`)
  }

  async fetch(request: Request) {
    const message = (await request.json()) as Message
    const sql = this.storage.sql
    const now = Date.now()
    if ('verification' in message) {
      // Use Data Studio for setup. Never trust it as a signing key.
      const expires = now + 10 * 60_000
      sql.exec('DELETE FROM setup WHERE expires <= ?', now)
      const row = sql.exec(
        'INSERT OR IGNORE INTO setup VALUES (1, ?, ?)',
        message.verification,
        expires,
      )
      if (row.rowsWritten) await this.storage.setAlarm(expires)
      return new Response(null, { status: 200 })
    }

    sql.exec('DELETE FROM setup')
    sql.exec('DELETE FROM events WHERE received < ?', now - 49 * 3600_000)
    const insert = sql.exec(
      'INSERT OR IGNORE INTO events (id, received, edited_page) VALUES (?, ?, ?)',
      message.id,
      now,
      message.editedPage,
    )
    // Keep the first deadline even if edits arrive continuously.
    if (insert.rowsWritten) {
      const deadline = now + 10_000
      const alarm = await this.storage.getAlarm()
      if (alarm === null || alarm > deadline) await this.storage.setAlarm(deadline)
    }
    return new Response(null, { status: 200 })
  }

  async alarm() {
    const sql = this.storage.sql
    sql.exec('DELETE FROM setup WHERE expires <= ?', Date.now())
    const batch = sql
      .exec<{ seq: number; edited_page: string | null }>(
        'SELECT seq, edited_page FROM events WHERE pending = 1 ORDER BY seq',
      )
      .toArray()
    if (!batch.length) return
    const edits = new Set(batch.flatMap(({ edited_page }) => (edited_page ? [edited_page] : [])))
    // Throw on failure so the alarm retries. Later arrivals belong to the next batch.
    await rebuildIfChanged(this.env, edits)
    sql.exec(
      'UPDATE events SET pending = 0, edited_page = NULL WHERE pending = 1 AND seq <= ?',
      batch[batch.length - 1].seq,
    )
  }
}
