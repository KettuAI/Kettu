// `ssh-audit.jsonl`: host-local append-only audit log for Managed SSH Servers. Rotates at 10 MB
// and retains 30 days of records. Excluded from diagnostics bundles and problem reports.

import { appendFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SshAuditQuery, SshAuditRecord } from '@shared/ssh-vault'
import type { Logger } from './log'

const MAX_BYTES = 10 * 1024 * 1024
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000

export function sshAuditFile(dataPath: string): string {
  return join(dataPath, 'ssh-audit.jsonl')
}

export class SshAuditLog {
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly file: string,
    private readonly log: Logger,
  ) {}

  append(record: SshAuditRecord): Promise<void> {
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true })
        await this.rotateIfNeeded()
        await appendFile(this.file, `${JSON.stringify(record)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        })
      })
      .catch((error: unknown) => {
        this.log.error('Could not append SSH audit record', error)
      })
    return this.writeQueue
  }

  async query(options: SshAuditQuery = {}): Promise<SshAuditRecord[]> {
    await this.writeQueue
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
    const cutoff = Date.now() - RETENTION_MS
    const records = await this.readAll(cutoff)
    const action = options.action && options.action !== 'all' ? options.action : null
    const q = options.query?.trim().toLowerCase() ?? ''

    const filtered: SshAuditRecord[] = []
    for (let i = records.length - 1; i >= 0 && filtered.length < limit; i--) {
      const rec = records[i]!
      if (action && rec.action !== action) continue
      if (q) {
        const hay =
          `${rec.sessionId} ${rec.agentName} ${rec.servers.join(' ')} ${rec.command ?? ''} ${rec.path ?? ''} ${rec.summary}`.toLowerCase()
        if (!hay.includes(q)) continue
      }
      filtered.push(rec)
    }
    return filtered
  }

  async exportJsonl(): Promise<string> {
    await this.writeQueue
    const records = await this.readAll(Date.now() - RETENTION_MS)
    return records.map((r) => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : '')
  }

  /** Waits for pending audit record writes to complete before shutdown. */
  flush(): Promise<void> {
    return this.writeQueue
  }

  private async readAll(cutoff: number): Promise<SshAuditRecord[]> {
    const out: SshAuditRecord[] = []
    for (const path of [`${this.file}.1`, this.file]) {
      let text: string
      try {
        text = await readFile(path, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as SshAuditRecord
          if (typeof parsed.timestamp === 'number' && parsed.timestamp >= cutoff) {
            out.push(parsed)
          }
        } catch {
          // Ignore truncated trailing lines from crashes.
        }
      }
    }
    return out
  }

  private async rotateIfNeeded(): Promise<void> {
    let info
    try {
      info = await stat(this.file)
    } catch {
      return
    }
    if (info.size < MAX_BYTES) return
    const backup = `${this.file}.1`
    try {
      await unlink(backup)
    } catch {
      // No prior rotated file.
    }
    await rename(this.file, backup)
  }
}
