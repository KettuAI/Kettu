// What a recall does to one installed plugin: which recall names it, that it is turned off for it and
// goes back to what it was, and that a package one names is not installed. The service turns the
// plugin off and on, in its own queue.

import { createHash } from 'node:crypto'
import {
  packageFingerprint,
  recallText,
  type PluginRecallList,
  type PluginRecallNotice,
  type PluginRecallState,
} from '@shared/plugin-recalls'
import type { PluginContents, PluginSource } from '@shared/plugins'
import { HostError } from '../errors'
import { currentLocale, t } from '../i18n'
import { logText } from '../localized-error'
import type { LogFn } from '../storage'
import type { PackageFile, PluginPackage } from './package'
import {
  openRecall,
  recallNotice,
  recallsOf,
  type HeldRecall,
  type RecallSubject,
} from './recall-match'
import type { PluginRecord } from './store'

/** The recalls as the service reads them; absent in a host that keeps none. */
export interface RecallSource {
  /** Wait for the locally kept list before a recovered plugin can start. */
  read?(): Promise<void>
  /** The last good list; null until one was read. */
  list(): PluginRecallList | null
  /** Has the latest list asked for, and waits a moment for it. */
  fresh(): Promise<void>
}

export function fingerprintOf(files: readonly PackageFile[]): string {
  return packageFingerprint(
    files.map((file) => ({
      path: file.path,
      sha256: createHash('sha256').update(file.data).digest('hex'),
    })),
  )
}

/** A package read from its source, or the one in place, as a recall can name it. */
interface NamedPackage {
  source: PluginSource
  revision: string | null
  pkg: Pick<PluginPackage, 'contents' | 'files'>
}

function subjectOf(what: {
  source: PluginSource
  contents: Pick<PluginContents, 'version'>
  revision: string | null
  fingerprint?: string
}): RecallSubject {
  const { source } = what
  return {
    listingId: source.kind === 'kettu' ? source.id : null,
    version: source.kind === 'kettu' ? what.revision : what.contents.version,
    repository: source.kind === 'github' ? source.url : null,
    fingerprint: what.fingerprint ?? null,
  }
}

function refusal(recall: PluginRecallNotice): HostError {
  const reason = recallText(recall.reason, currentLocale())
  return new HostError('conflict', t('plugins.recalled', { reason }))
}

/** What the service does for a recall, inside its queue of changes. */
export interface RecallSteps {
  /** The files of the package in place. */
  files(record: PluginRecord): Promise<PackageFile[]>
  /** Turns the plugin off at once: its script, and what follows the plugin. */
  turnOff(record: PluginRecord): void
  /** Turns off its skills and MCP servers that are on; whether any was. */
  turnOffItems(record: PluginRecord): Promise<boolean>
  turnOn(record: PluginRecord): Promise<unknown>
  log: LogFn
}

export class RecallHold {
  constructor(
    private readonly source: RecallSource | null,
    private readonly steps: RecallSteps,
  ) {}

  /** The recall that names a package and that the user has not said yes to. */
  named(what: NamedPackage, accepted: readonly string[] = []): PluginRecallNotice | null {
    const list = this.list()
    if (!list) return null
    const { contents, files } = what.pkg
    const subject = subjectOf({ ...what, contents, fingerprint: fingerprintOf(files) })
    const recall = openRecall(list, subject, accepted)
    return recall && recallNotice(recall)
  }

  /** Refuses to install a package that a recall names, unless the user said yes to that recall. */
  async refuse(what: NamedPackage, accepted?: readonly string[]): Promise<void> {
    await this.source?.fresh()
    const recall = this.named(what, accepted)
    if (recall) throw refusal(recall)
  }

  /**
   * Before a plugin is turned on: refuses it while a recall names it, unless `acceptRecall` is that
   * recall, which the plugin then keeps, so this host does not stop it for that one again.
   */
  async agree(record: PluginRecord, acceptRecall: string | undefined): Promise<void> {
    await this.source?.fresh()
    const recall = this.on(record)
    if (recall && recall.id === acceptRecall) {
      record.recallsAccepted = [...(record.recallsAccepted ?? []), recall.id]
    }
    const left = this.on(record)
    if (left) throw refusal(left)
    delete record.recall
  }

  /**
   * Turns a plugin off for a recall that names it, or back to what it was once none does. A record
   * older than fingerprints gets its own, which a report names too.
   */
  async settle(record: PluginRecord): Promise<boolean> {
    const known = record.fingerprint !== undefined
    await this.identify(record)
    if (!this.list()) return !known && record.fingerprint !== undefined
    const recall = this.on(record)
    const held = record.recall
    if (!recall) return held ? this.release(record, held) : !known && !!record.fingerprint
    record.recall = { ...recallNotice(recall), wasEnabled: held?.wasEnabled ?? record.enabled }
    const stopped = record.enabled
    // The script goes first, whatever becomes of the lists the settings' owner holds.
    if (stopped) this.steps.turnOff(record)
    let items = false
    try {
      items = await this.steps.turnOffItems(record)
    } catch (error) {
      this.steps.log(
        'warn',
        `Could not turn off what the recalled plugin ${record.id} brought: ${logText(error)}`,
      )
    }
    const changed =
      stopped || items || JSON.stringify(record.recall) !== JSON.stringify(held) || !known
    if (stopped || items) {
      this.steps.log('warn', `Turned off the plugin ${record.id} for the recall ${recall.id}`)
    }
    return changed
  }

  /**
   * Notes the recall on every plugin that is on and named, and has it off, in one go once all were
   * looked at. Whether a record changed.
   */
  async holdBack(
    records: readonly PluginRecord[],
    touch: (record: PluginRecord) => void,
  ): Promise<boolean> {
    await this.source?.read?.()
    if (!this.list()) return false
    const on = records.filter((record) => record.enabled)
    const unknown = on.filter((record) => record.fingerprint === undefined)
    for (const record of unknown) await this.identify(record)
    const named = on.flatMap((record) => {
      const recall = this.on(record)
      return recall ? [{ record, recall }] : []
    })
    for (const { record, recall } of named) {
      record.recall = { ...recallNotice(recall), wasEnabled: true }
      record.enabled = false
      touch(record)
      this.steps.log('warn', `Kept the plugin ${record.id} off for the recall ${recall.id}`)
    }
    return named.length > 0 || unknown.some((record) => record.fingerprint !== undefined)
  }

  private async identify(record: PluginRecord): Promise<void> {
    try {
      await this.fingerprint(record)
    } catch (error) {
      this.steps.log('warn', `Could not read the package of ${record.id}: ${logText(error)}`)
    }
  }

  private async release(record: PluginRecord, held: HeldRecall): Promise<boolean> {
    delete record.recall
    try {
      if (held.wasEnabled) await this.steps.turnOn(record)
    } catch (error) {
      record.recall = held
      this.steps.log(
        'warn',
        `Could not turn the plugin ${record.id} on again after its recall: ${logText(error)}`,
      )
      return false
    }
    this.steps.log('info', `The recall ${held.id} no longer names the plugin ${record.id}`)
    return true
  }

  /** The recall on a plugin as clients show it, one the user turned it on in spite of too. */
  view(record: PluginRecord): PluginRecallState | null {
    if (record.recall) {
      return {
        ...recallNotice(record.recall),
        stopped: true,
        wasEnabled: record.recall.wasEnabled,
      }
    }
    if (!record.recallsAccepted?.length) return null
    const known = recallsOf(this.list(), subjectOf(record))[0]
    return known ? { ...recallNotice(known), stopped: false } : null
  }

  /** The fingerprint of the package in place, read once for a record older than fingerprints. */
  async fingerprint(record: PluginRecord): Promise<string> {
    record.fingerprint ??= fingerprintOf(await this.steps.files(record))
    return record.fingerprint
  }

  private list(): PluginRecallList | null {
    return this.source?.list() ?? null
  }

  /** The recall that keeps an installed plugin off, or would; its own while no list was read. */
  private on(record: PluginRecord): PluginRecallNotice | null {
    const accepted = record.recallsAccepted ?? []
    const list = this.list()
    if (list) return openRecall(list, subjectOf(record), accepted)
    return record.recall && !accepted.includes(record.recall.id) ? record.recall : null
  }
}
