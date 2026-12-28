// Gives sessions imported without a title one from their source. Up to 0.1.104 Antigravity's own
// records were not understood, and a migration left out the title of a session it resumes.

import { harnessOf } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { ImportTimesHost } from './import-times'
import { isIgnoredUpstreamTitle, sanitizedTitle } from './titles'

/** What it needs of the session manager. */
export interface ImportTitlesHost extends ImportTimesHost {
  stopped(): boolean
}

export class ImportTitles {
  constructor(private readonly host: ImportTitlesHost) {}

  /** Looks each untitled import up once for good, one after another, without opening it. */
  async fill(): Promise<void> {
    if (!this.host.deps.importDiscovery) return
    for (const record of [...this.host.records.values()]) {
      if (this.host.stopped()) return
      if (!record.imported || record.importTitleChecked || !this.untitled(record)) continue
      try {
        await this.fillOne(record)
      } catch {
        // Looked up again at the next start.
      }
    }
  }

  private untitled(record: SessionRecord): boolean {
    return (
      record.title === null &&
      record.customTitle === undefined &&
      record.titleSource === undefined &&
      !this.host.live.get(record.id)?.thread.session.title
    )
  }

  private async fillOne(record: SessionRecord): Promise<void> {
    const { host } = this
    const title = await this.sourceTitle(record)
    if (host.stopped() || host.records.get(record.id) !== record) return
    record.importTitleChecked = true
    // It may have been opened, used or renamed meanwhile.
    if (title !== null && this.untitled(record)) {
      record.title = title
      record.titleSource = 'agent'
      const live = host.live.get(record.id)
      if (live) {
        live.record.title = title
        live.record.titleSource = 'agent'
        host.update(live, { title })
      }
      host.touch(record.id)
    }
    host.saveIndex(record.id)
  }

  /** The title its source's file gives, or its first message; null when the file is gone. */
  private async sourceTitle(record: SessionRecord): Promise<string | null> {
    const { importInfo: info } = record
    // Without this, a session that went on with another agent does not tell where it came from.
    if (!info?.sourceSessionId && record.earlier?.length) return null
    const nativeSessionId = info?.sourceSessionId ?? record.acpSessionId
    if (!nativeSessionId) return null
    const preview = await this.host.deps.importDiscovery!.preview({
      harnessId: info?.sourceHarness ?? harnessOf(record.agentId),
      agentId: record.agentId,
      nativeSessionId,
      configDir: info?.sourceConfigDir ?? record.configDir ?? null,
    })
    const title = sanitizedTitle(preview?.title ?? null)
    return isIgnoredUpstreamTitle(record.agentId, title) ||
      (info?.sourceHarness ? isIgnoredUpstreamTitle(info.sourceHarness, title) : false)
      ? null
      : title
  }
}
