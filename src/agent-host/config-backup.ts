// Shared AES-256-GCM sealed config backup primitives and per-agent backup ledger.
// Used whenever Kettu modifies an agent's terminal config files so secrets in backed-up
// configs are never written in plaintext alongside the original file.

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { JsonFile, type LogFn } from './storage'

export const BACKUP_KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16

/** Incremental backups kept per agent besides the first pre-modification snapshot. */
export const MAX_CONFIG_BACKUPS = 20

/** Strict UUID pattern for sealed blob filenames to prevent path traversal. */
export const BLOB_ID_RE = /^[0-9a-f-]{36}$/

/** Claude Code treats its config lock as stale past this, as proper-lockfile does by default. */
const CLAUDE_LOCK_STALE_MS = 10_000
const CLAUDE_LOCK_WAIT_MS = 5_000

/** AES-256-GCM with the key store's backup key: backed-up configs stay encrypted at rest. */
export function seal(key: Buffer, text: string): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

export function unseal(key: Buffer, sealed: Buffer): string {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new Error('A sealed copy is too short')
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES))
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
  return Buffer.concat([
    decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString('utf8')
}

/** The backup key from the key store's text, or null when it is not a 32-byte base64 key. */
export function backupKey(text: unknown): Buffer | null {
  if (typeof text !== 'string') return null
  const key = Buffer.from(text, 'base64')
  return key.length === BACKUP_KEY_BYTES ? key : null
}

/** A text file written atomically to its real target when symlinked, preserving its file mode. */
export async function writeInPlace(file: string, text: string): Promise<void> {
  const target = await realpath(file).catch(() => file)
  const mode = await stat(target).then(
    (info) => info.mode & 0o777,
    () => 0o600,
  )
  await mkdir(path.dirname(target), { recursive: true })
  const temp = `${target}.kettu-${process.pid}-${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, { mode })
    await chmod(temp, mode)
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Claude Code's own lock on its config file: proper-lockfile's, a folder `<file>.lock` made with
 * mkdir and stale after 10 s, as Claude Code takes it around each save of `~/.claude.json`.
 */
export async function withClaudeLock<T>(file: string, run: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  const until = Date.now() + CLAUDE_LOCK_WAIT_MS
  for (;;) {
    try {
      await mkdir(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const held = await stat(lock).catch(() => null)
      if (held && Date.now() - held.mtimeMs > CLAUDE_LOCK_STALE_MS) {
        await rmdir(lock).catch(() => {})
        continue
      }
      if (Date.now() > until) {
        throw new Error('Claude Code is writing its file; try again', { cause: error })
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  try {
    return await run()
  } finally {
    await rmdir(lock).catch(() => {})
  }
}

/** Keeps the latest initial (`first: true`) snapshot plus the newest `maxKeep` incremental ones. */
export function pruneSealedBackups<T extends { first: boolean }>(
  backups: readonly T[],
  maxKeep: number = MAX_CONFIG_BACKUPS,
): { kept: T[]; dropped: T[] } {
  const first = backups.filter((backup) => backup.first).slice(-1)
  const rest = backups.filter((backup) => !backup.first)
  const droppedRest = rest.slice(0, Math.max(0, rest.length - maxKeep))
  const kept = [...first, ...rest.slice(droppedRest.length)]
  const dropped = [
    ...droppedRest,
    ...backups.filter((backup) => backup.first && !first.includes(backup)),
  ]
  return { kept, dropped }
}

/** Encrypted `<uuid>.bin` blob store inside a `0700` folder with `0600` files. */
export class SealedBlobStore {
  constructor(
    private readonly folder: string,
    private readonly getKey: () => Buffer | null,
  ) {}

  hasKey(): boolean {
    return this.getKey() !== null
  }

  async sealText(text: string): Promise<string> {
    const key = this.getKey()
    if (!key) throw new Error('Kettu cannot keep a sealed backup on this computer now')
    const id = randomUUID()
    await mkdir(this.folder, { recursive: true, mode: 0o700 })
    const file = path.join(this.folder, `${id}.bin`)
    await writeFile(file, seal(key, text), { mode: 0o600 })
    await chmod(file, 0o600).catch(() => {})
    return id
  }

  async unsealText(id: string): Promise<string> {
    if (!BLOB_ID_RE.test(id)) throw new Error('Invalid sealed backup id')
    const key = this.getKey()
    if (!key) throw new Error('Kettu cannot open its sealed backups on this computer now')
    return unseal(key, await readFile(path.join(this.folder, `${id}.bin`)))
  }

  async drop(id: string | null | undefined): Promise<void> {
    if (!id || !BLOB_ID_RE.test(id)) return
    await rm(path.join(this.folder, `${id}.bin`), { force: true })
  }
}

export type ConfigBackupReason = 'write' | 'update' | 'clear' | 'restore'

export interface SealedBackupFile {
  path: string
  /** Sealed blob UUID in the backup store, or null when the file did not exist before the change. */
  blob: string | null
}

export interface SealedConfigBackupRecord {
  id: string
  at: number
  reason: ConfigBackupReason
  /** True for the first snapshot recorded before Kettu ever modified this agent's terminal config. */
  first: boolean
  files: SealedBackupFile[]
}

export interface SealedConfigBackupSummary {
  id: string
  at: number
  reason: ConfigBackupReason
  first: boolean
  files: string[]
}

interface AgentBackupBucket {
  backups: SealedConfigBackupRecord[]
}

export interface SealedConfigBackupLedger {
  version: 1
  agents: Record<string, AgentBackupBucket>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSealedConfigBackupRecord(value: unknown): value is SealedConfigBackupRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.at === 'number' &&
    ['write', 'update', 'clear', 'restore'].includes(value.reason as string) &&
    typeof value.first === 'boolean' &&
    Array.isArray(value.files) &&
    value.files.every(
      (file) =>
        isRecord(file) &&
        typeof file.path === 'string' &&
        (file.blob === null || (typeof file.blob === 'string' && BLOB_ID_RE.test(file.blob))),
    )
  )
}

function isAgentBackupBucket(value: unknown): value is AgentBackupBucket {
  return (
    isRecord(value) &&
    Array.isArray(value.backups) &&
    value.backups.every(isSealedConfigBackupRecord)
  )
}

export function configBackupsLedgerFile(
  filePath: string,
  log: LogFn,
): JsonFile<SealedConfigBackupLedger> {
  return new JsonFile<SealedConfigBackupLedger>({
    file: filePath,
    version: 1,
    migrations: {},
    log,
    empty: () => ({ version: 1, agents: {} }),
    parse: ({ agents }) =>
      isRecord(agents) && Object.values(agents).every(isAgentBackupBucket)
        ? { version: 1, agents: agents as Record<string, AgentBackupBucket> }
        : 'invalid agents',
  })
}

export function providerTerminalBackupsFile(
  dataPath: string,
  log: LogFn,
): JsonFile<SealedConfigBackupLedger> {
  return configBackupsLedgerFile(
    path.join(dataPath, 'state', 'provider-terminal-backups.json'),
    log,
  )
}

export interface SealedConfigBackupsDeps {
  folder: string
  ledger: JsonFile<SealedConfigBackupLedger>
  log: LogFn
  key(): Buffer | null
  /** Lazily initializes the key store's backup key before the first write or restore. */
  ensureKey?: () => Promise<void>
  maxBackups?: number
}

/**
 * Per-agent encrypted backup manager for terminal config edits: seals every file before each
 * write with AES-256-GCM using the key store's backup key, rotates old snapshots while keeping
 * the initial snapshot, and supports restoring any recorded snapshot.
 */
export class SealedConfigBackups {
  private readonly blobs: SealedBlobStore
  private readonly maxBackups: number
  private ledger: SealedConfigBackupLedger | null = null
  private ledgerUnreadable = false
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: SealedConfigBackupsDeps) {
    this.blobs = new SealedBlobStore(deps.folder, () => deps.key())
    this.maxBackups = deps.maxBackups ?? MAX_CONFIG_BACKUPS
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.catch(() => {})
    return next
  }

  private async load(): Promise<SealedConfigBackupLedger> {
    if (this.ledger) return this.ledger
    try {
      this.ledger = await this.deps.ledger.load()
      this.ledgerUnreadable = false
    } catch (error: unknown) {
      this.ledgerUnreadable = true
      this.deps.log('warn', `Could not read the config backup record: ${(error as Error).message}`)
      return { version: 1 as const, agents: {} }
    }
    return this.ledger
  }

  private assertWritableLedger(): void {
    if (this.deps.ledger.readOnly) {
      throw new Error('The config backup record is from a newer version of Kettu and is read-only')
    }
    if (this.ledgerUnreadable) {
      throw new Error('Could not read the config backup record; refusing to modify config')
    }
  }

  private async save(
    nextLedger: SealedConfigBackupLedger,
    previousLedger: SealedConfigBackupLedger,
  ): Promise<boolean> {
    if (this.deps.ledger.readOnly) return false
    this.deps.ledger.save(nextLedger)
    const written = await this.deps.ledger.flushWritten()
    if (!written) {
      // Replace the queued retry snapshot so a later retry cannot persist the rolled-back record.
      this.deps.ledger.save(previousLedger)
      return false
    }
    this.ledger = nextLedger
    return true
  }

  private async revertFileIfUnchanged(
    file: string,
    expected: string | null,
    previous: string | null,
    claudeLock = false,
  ): Promise<'reverted' | 'changed' | 'failed'> {
    const attempt = async (): Promise<'reverted' | 'changed' | 'failed'> => {
      try {
        const current = await readTextIfExists(file)
        if (current !== expected) return 'changed'
        if (previous !== null) {
          await writeInPlace(file, previous)
        } else {
          await rm(file, { force: true })
        }
        return 'reverted'
      } catch {
        return 'failed'
      }
    }
    return claudeLock ? withClaudeLock(file, attempt).catch(() => 'failed' as const) : attempt()
  }

  private async requireKey(): Promise<void> {
    if (this.deps.key()) return
    if (this.deps.ensureKey) await this.deps.ensureKey()
    if (!this.deps.key()) {
      throw new Error('Kettu cannot keep a sealed backup on this computer now')
    }
  }

  /**
   * Computes `nextText(before)`, seals the current file contents before writing, atomically
   * replaces the file, and records the encrypted backup under `agentId`.
   */
  writeFile(params: {
    agentId: string
    file: string
    reason: Exclude<ConfigBackupReason, 'restore'>
    claudeLock?: boolean
    nextText: (before: string | null) => string | null | Promise<string | null>
  }): Promise<{ written: boolean; backupId: string | null }> {
    return this.run(async () => {
      await this.requireKey()
      const ledger = await this.load()
      this.assertWritableLedger()
      const before = await readTextIfExists(params.file)
      const after = await params.nextText(before)
      if (after === null || after === before) {
        return { written: false, backupId: null }
      }

      const blob = before !== null ? await this.blobs.sealText(before) : null
      const put = () => writeInPlace(params.file, after)
      try {
        await (params.claudeLock ? withClaudeLock(params.file, put) : put())
      } catch (error) {
        await this.blobs.drop(blob)
        throw error
      }

      const existing = ledger.agents[params.agentId]?.backups ?? []
      const record: SealedConfigBackupRecord = {
        id: randomUUID(),
        at: Date.now(),
        reason: params.reason,
        first: !existing.some((item) => item.first),
        files: [{ path: params.file, blob }],
      }
      const { kept, dropped } = pruneSealedBackups([...existing, record], this.maxBackups)
      const nextLedger: SealedConfigBackupLedger = {
        ...ledger,
        agents: {
          ...ledger.agents,
          [params.agentId]: { backups: kept },
        },
      }
      if (!(await this.save(nextLedger, ledger))) {
        const outcome = await this.revertFileIfUnchanged(
          params.file,
          after,
          before,
          params.claudeLock,
        )
        await this.blobs.drop(blob).catch(() => {})
        if (outcome === 'changed') {
          throw new Error(
            'Could not save the config backup record; config file changed after write so it was left untouched',
          )
        }
        if (outcome === 'failed') {
          throw new Error(
            'Could not save the config backup record and could not revert the config change',
          )
        }
        throw new Error('Could not save the config backup record; reverted the config change')
      }
      for (const old of dropped) {
        for (const entry of old.files) await this.blobs.drop(entry.blob)
      }
      return { written: true, backupId: record.id }
    })
  }

  /** Lists recorded backups for an agent, newest first. */
  list(agentId: string): Promise<SealedConfigBackupSummary[]> {
    return this.run(async () => {
      const bucket = (await this.load()).agents[agentId]
      return (bucket?.backups ?? [])
        .map((backup, index) => ({ backup, index }))
        .sort((a, b) => b.backup.at - a.backup.at || b.index - a.index)
        .map(({ backup }) => ({
          id: backup.id,
          at: backup.at,
          reason: backup.reason,
          first: backup.first,
          files: backup.files.map((file) => file.path),
        }))
    })
  }

  /**
   * Restores every file in `backupId` back to its sealed contents (or removes it when it did
   * not exist before that change), sealing the current files first so the restore is reversible.
   */
  restore(agentId: string, backupId: string): Promise<void> {
    return this.run(async () => {
      await this.requireKey()
      const ledger = await this.load()
      this.assertWritableLedger()
      const existing = ledger.agents[agentId]?.backups ?? []
      const target = existing.find((item) => item.id === backupId)
      if (!target) throw new Error('No such backup')

      // Unseal every target snapshot before modifying any file on disk.
      const toRestore: { path: string; text: string | null }[] = []
      for (const file of target.files) {
        toRestore.push({
          path: file.path,
          text: file.blob !== null ? await this.blobs.unsealText(file.blob) : null,
        })
      }

      const preRestore: {
        path: string
        before: string | null
        after: string | null
        blob: string | null
      }[] = []
      try {
        for (const item of toRestore) {
          const current = await readTextIfExists(item.path)
          preRestore.push({
            path: item.path,
            before: current,
            after: item.text,
            blob: current !== null ? await this.blobs.sealText(current) : null,
          })
        }
        for (const item of toRestore) {
          if (item.text !== null) {
            await writeInPlace(item.path, item.text)
          } else {
            await rm(item.path, { force: true })
          }
        }
      } catch (error) {
        for (const file of preRestore) await this.blobs.drop(file.blob)
        throw error
      }

      const record: SealedConfigBackupRecord = {
        id: randomUUID(),
        at: Date.now(),
        reason: 'restore',
        first: false,
        files: preRestore.map(({ path: filePath, blob }) => ({ path: filePath, blob })),
      }
      const { kept, dropped } = pruneSealedBackups([...existing, record], this.maxBackups)
      const nextLedger: SealedConfigBackupLedger = {
        ...ledger,
        agents: {
          ...ledger.agents,
          [agentId]: { backups: kept },
        },
      }
      if (!(await this.save(nextLedger, ledger))) {
        let changed = false
        let failed = false
        for (const item of preRestore) {
          const outcome = await this.revertFileIfUnchanged(item.path, item.after, item.before)
          if (outcome === 'changed') changed = true
          else if (outcome === 'failed') failed = true
        }
        for (const item of preRestore) await this.blobs.drop(item.blob).catch(() => {})
        if (failed) {
          throw new Error(
            'Could not save the config backup record and could not revert the restored config',
          )
        }
        if (changed) {
          throw new Error(
            'Could not save the config backup record; restored config file changed after write so it was left untouched',
          )
        }
        throw new Error('Could not save the config backup record; reverted the restored config')
      }
      for (const old of dropped) {
        for (const entry of old.files) await this.blobs.drop(entry.blob)
      }
    })
  }
}
