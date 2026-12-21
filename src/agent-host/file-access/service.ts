// Kettu's `request_file_access` MCP tool service: handles macOS privacy-protected path requests,
// tracks per-turn declined paths, polls Full Disk Access from a fresh child process every 1.5s,
// and coordinates single-file attachment copies and 5-minute timeouts.

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  FILE_ACCESS_MAX_PATHS,
  FILE_ACCESS_POLL_MS,
  FILE_ACCESS_TOOL,
  FILE_ACCESS_WAIT_MS,
  isFileAccessMode,
  normalizeFileAccessPath,
  type FileAccessCopiedFile,
  type FileAccessMode,
  type FileAccessOutcome,
  type FileAccessReopenItem,
  type FileAccessStatus,
} from '@shared/file-access'
import type { Platform } from '@shared/platform'
import type { Caller } from '../artifacts/tools'

export { FILE_ACCESS_TOOL }
export const FILE_ACCESS_TOOL_NAMES = [FILE_ACCESS_TOOL] as const

export const FILE_ACCESS_TOOLS: Tool[] = [
  {
    name: FILE_ACCESS_TOOL,
    title: 'Request macOS file access',
    description:
      'On macOS, asks the user to grant Full Disk Access or share a read-only copy when reading, ' +
      'listing, or writing a path failed with Operation not permitted.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: FILE_ACCESS_MAX_PATHS,
          items: { type: 'string', minLength: 1 },
          description: 'Blocked path(s).',
        },
        access: {
          type: 'string',
          enum: ['read', 'write'],
          description: 'Required access mode.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          description: 'Why access is needed.',
        },
      },
      required: ['paths', 'access', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export interface FileAccessAskInfo {
  paths: string[]
  access: FileAccessMode
  reason: string
  hasDirectory: boolean
}

export interface FileAccessSettleInfo {
  outcome: FileAccessOutcome
  copied?: FileAccessCopiedFile[]
}

export interface FileAccessToolsDeps {
  platform: Platform
  /** True for the desktop app; false for the headless macOS daemon. */
  isDesktopApp: boolean
  homeDir?: string
  /** Probes Full Disk Access from a freshly spawned child process. */
  probeFullDiskAccess: () => Promise<FileAccessStatus>
  /** Optional directory check (defaults to `fs.stat` + trailing slash check). */
  isDirectory?: (path: string) => Promise<boolean>
  /** Posts the waiting card in the owning session's thread; returns the created entry id. */
  asked: (sessionId: string, requestId: number, info: FileAccessAskInfo) => string | null
  /** Updates the thread card once settled. */
  settled: (requestId: number, info: FileAccessSettleInfo) => void
  /** Resolves a subagent caller session to its owning session when applicable. */
  ownerSession?: (sessionId: string) => string | null
  waitMs?: number
  pollMs?: number
}

interface PendingWait {
  requestId: number
  sessionId: string
  entryId: string | null
  paths: string[]
  normalizedPaths: string[]
  access: FileAccessMode
  reason: string
  timer: ReturnType<typeof setTimeout>
  cleanupAbort: (() => void) | null
  resolve: (result: FileAccessSettleInfo) => void
}

interface PreWait {
  sessionId: string
  controller: AbortController
  rememberDeclined: boolean
}

const ALLOWED_KEYS = new Set(['paths', 'access', 'reason'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { code: 'invalid', message },
    isError: true,
  }
}

function resultPayload(
  status: FileAccessOutcome,
  message: string,
  extra: Record<string, unknown> = {},
): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { status, message, ...extra },
  }
}

async function defaultIsDirectory(targetPath: string): Promise<boolean> {
  if (targetPath.length > 1 && targetPath.endsWith('/')) return true
  try {
    const info = await stat(targetPath)
    return info.isDirectory()
  } catch {
    return false
  }
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  ...signals: Array<AbortSignal | undefined>
): Promise<T | null> {
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  if (active.length === 0) return promise
  if (active.some((s) => s.aborted)) {
    void promise.catch(() => undefined)
    return Promise.resolve(null)
  }

  return new Promise<T | null>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      for (const s of active) s.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(null)
    }
    for (const s of active) s.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

export class FileAccessTools {
  private nextRequestId = 1
  private readonly preWaits = new Set<PreWait>()
  private readonly waits = new Map<number, PendingWait>()
  /** Per-session normalized paths declined during the current turn. */
  private readonly declinedInTurn = new Map<string, Set<string>>()
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private polling = false

  constructor(private readonly deps: FileAccessToolsDeps) {}

  private get homeDir(): string {
    return this.deps.homeDir ?? homedir()
  }

  private get waitMs(): number {
    return this.deps.waitMs ?? FILE_ACCESS_WAIT_MS
  }

  private get pollMs(): number {
    return this.deps.pollMs ?? FILE_ACCESS_POLL_MS
  }

  async call(
    caller: Caller,
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    if (name !== FILE_ACCESS_TOOL) return invalid(`Unknown tool ${name}.`)
    if (!isPlainObject(input)) return invalid('Arguments must be an object.')
    for (const key of Object.keys(input)) {
      if (!ALLOWED_KEYS.has(key)) return invalid(`Unknown argument "${key}".`)
    }

    const rawPaths = input.paths
    if (
      !Array.isArray(rawPaths) ||
      rawPaths.length === 0 ||
      rawPaths.length > FILE_ACCESS_MAX_PATHS ||
      !rawPaths.every((p) => typeof p === 'string' && p.trim().length > 0 && p.length <= 4_096)
    ) {
      return invalid(
        `paths must be a non-empty array of 1-${FILE_ACCESS_MAX_PATHS} non-empty path strings.`,
      )
    }

    if (!isFileAccessMode(input.access)) {
      return invalid('access must be "read" or "write".')
    }
    const access = input.access

    if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
      return invalid('reason must be a non-empty string.')
    }
    const reason = input.reason.trim().slice(0, 500)

    if (this.deps.platform !== 'darwin') {
      return resultPayload(
        'not_applicable',
        'macOS file access permissions do not apply on this operating system.',
        { reason: 'not_macos' },
      )
    }
    if (!this.deps.isDesktopApp) {
      return resultPayload(
        'not_applicable',
        'Interactive macOS file access prompts are only available in the Kettu desktop app, not in the macOS daemon.',
        { reason: 'daemon' },
      )
    }

    const sessionId = this.deps.ownerSession?.(caller.sessionId) ?? caller.sessionId
    const dedupedPaths: string[] = []
    const normalizedPaths: string[] = []
    const seen = new Set<string>()
    for (const raw of rawPaths as string[]) {
      const trimmed = raw.trim()
      const normalized = normalizeFileAccessPath(trimmed, this.homeDir) || trimmed
      if (seen.has(normalized)) continue
      seen.add(normalized)
      dedupedPaths.push(trimmed)
      normalizedPaths.push(normalized)
    }

    // Same path declined earlier in the same turn returns `declined` immediately without a card.
    const declinedSet = this.declinedInTurn.get(sessionId)
    if (declinedSet && normalizedPaths.every((p) => declinedSet.has(p))) {
      return resultPayload(
        'declined',
        'The user already declined access to these path(s) in this turn. Stop and explain what was blocked.',
        { reason: 'previously_declined' },
      )
    }

    if (signal?.aborted) {
      this.recordDeclined(sessionId, normalizedPaths)
      return resultPayload('declined', 'The file access request was cancelled before completion.')
    }

    const preWait: PreWait = {
      sessionId,
      controller: new AbortController(),
      rememberDeclined: false,
    }
    this.preWaits.add(preWait)

    const cancelIfAborted = (): CallToolResult | null => {
      if (preWait.controller.signal.aborted) {
        if (preWait.rememberDeclined) this.recordDeclined(sessionId, normalizedPaths)
        return resultPayload('declined', 'The file access request was cancelled before completion.')
      }
      if (signal?.aborted) {
        this.recordDeclined(sessionId, normalizedPaths)
        return resultPayload('declined', 'The file access request was cancelled before completion.')
      }
      return null
    }

    let requestId = 0
    let entryId: string | null = null
    try {
      // If Full Disk Access is already active, let the agent retry right away without showing a card.
      const initialStatus = await awaitWithAbort(
        this.deps.probeFullDiskAccess().catch(() => 'unknown' as const),
        signal,
        preWait.controller.signal,
      )
      const abortedAfterProbe = cancelIfAborted()
      if (abortedAfterProbe) return abortedAfterProbe
      if (initialStatus === 'granted') {
        return resultPayload(
          'granted',
          'Full Disk Access is already enabled for Kettu. Retry accessing the path(s).',
        )
      }

      const checkDir = this.deps.isDirectory ?? defaultIsDirectory
      const dirFlags = await awaitWithAbort(
        Promise.all(
          normalizedPaths.map((p, index) => {
            const raw = dedupedPaths[index]!
            return raw.endsWith('/') ? Promise.resolve(true) : checkDir(p).catch(() => false)
          }),
        ),
        signal,
        preWait.controller.signal,
      )
      const abortedAfterStat = cancelIfAborted()
      if (abortedAfterStat) return abortedAfterStat
      const hasDirectory = (dirFlags ?? []).some(Boolean)

      requestId = this.nextRequestId++
      entryId = this.deps.asked(sessionId, requestId, {
        paths: normalizedPaths,
        access,
        reason,
        hasDirectory,
      })
      if (entryId === null) {
        return resultPayload(
          'declined',
          'Could not show the file access prompt because the session is no longer active.',
        )
      }
      const abortedAfterAsk = cancelIfAborted()
      if (abortedAfterAsk) {
        this.deps.settled(requestId, { outcome: 'declined' })
        return abortedAfterAsk
      }
    } finally {
      this.preWaits.delete(preWait)
    }

    const settled = await new Promise<FileAccessSettleInfo>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(requestId, { outcome: 'declined' }, true)
      }, this.waitMs)
      timer.unref?.()

      let cleanupAbort: (() => void) | null = null
      if (signal) {
        const onAbort = () => {
          this.settle(requestId, { outcome: 'declined' }, true)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }

      this.waits.set(requestId, {
        requestId,
        sessionId,
        entryId,
        paths: normalizedPaths,
        normalizedPaths,
        access,
        reason,
        timer,
        cleanupAbort,
        resolve,
      })
      this.schedulePoll()
    })

    return this.formatSettledResult(settled)
  }

  /** Called when the user declines ("Not now") from any window or device. */
  decline(requestId: number): boolean {
    return this.settle(requestId, { outcome: 'declined' }, true)
  }

  /** Called after the user picked a single file and Kettu copied it into session attachments. */
  completeCopied(requestId: number, copied: FileAccessCopiedFile[]): boolean {
    if (copied.length === 0) return false
    return this.settle(requestId, { outcome: 'copied', copied }, false)
  }

  /** Triggers an immediate Full Disk Access probe and settles all waiting calls if granted. */
  async probeNow(): Promise<boolean> {
    const status = await this.deps.probeFullDiskAccess().catch(() => 'unknown' as const)
    if (status === 'granted') {
      for (const requestId of [...this.waits.keys()]) {
        this.settle(requestId, { outcome: 'granted' }, false)
      }
      return true
    }
    return false
  }

  /** Settles any waiting request of `sessionId` as declined and clears its per-turn declined set. */
  turnEnded(sessionId: string): void {
    this.declineSessionWaits(sessionId, false)
    this.declinedInTurn.delete(sessionId)
  }

  /** Settles any waiting request when the user stops the turn. */
  stopped(sessionId: string): void {
    this.declineSessionWaits(sessionId, true)
  }

  /** Settles any waiting request when the session leaves memory, closes, or is deleted. */
  sessionLeft(sessionId: string): void {
    this.declineSessionWaits(sessionId, false)
    this.declinedInTurn.delete(sessionId)
  }

  /** Returns pending waits as reopen-recovery items before Kettu quits to reopen. */
  pendingReopenItems(): FileAccessReopenItem[] {
    const items: FileAccessReopenItem[] = []
    for (const wait of this.waits.values()) {
      if (!wait.entryId) continue
      items.push({
        sessionId: wait.sessionId,
        entryId: wait.entryId,
        paths: [...wait.paths],
        access: wait.access,
        source: 'tool',
      })
    }
    return items
  }

  /** Settles all waiting requests on host shutdown. */
  shutdown(): void {
    for (const preWait of [...this.preWaits]) {
      preWait.rememberDeclined = false
      preWait.controller.abort()
    }
    for (const requestId of [...this.waits.keys()]) {
      this.settle(requestId, { outcome: 'declined' }, false)
    }
    this.declinedInTurn.clear()
    this.stopPoll()
  }

  private declineSessionWaits(sessionId: string, rememberDeclined: boolean): void {
    for (const preWait of [...this.preWaits]) {
      if (preWait.sessionId === sessionId) {
        preWait.rememberDeclined = rememberDeclined
        preWait.controller.abort()
      }
    }
    for (const wait of [...this.waits.values()]) {
      if (wait.sessionId === sessionId) {
        this.settle(wait.requestId, { outcome: 'declined' }, rememberDeclined)
      }
    }
  }

  private recordDeclined(sessionId: string, paths: readonly string[]): void {
    let set = this.declinedInTurn.get(sessionId)
    if (!set) {
      set = new Set()
      this.declinedInTurn.set(sessionId, set)
    }
    for (const p of paths) set.add(p)
  }

  private settle(
    requestId: number,
    info: FileAccessSettleInfo,
    rememberDeclined: boolean,
  ): boolean {
    const wait = this.waits.get(requestId)
    if (!wait) return false
    this.waits.delete(requestId)
    clearTimeout(wait.timer)
    wait.cleanupAbort?.()
    if (info.outcome === 'declined' && rememberDeclined) {
      this.recordDeclined(wait.sessionId, wait.normalizedPaths)
    }
    this.deps.settled(requestId, info)
    wait.resolve(info)
    if (this.waits.size === 0) this.stopPoll()
    return true
  }

  private schedulePoll(): void {
    if (this.pollTimer || this.waits.size === 0) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.runPoll().finally(() => {
        if (this.waits.size > 0) this.schedulePoll()
      })
    }, this.pollMs)
    this.pollTimer.unref?.()
  }

  private stopPoll(): void {
    if (!this.pollTimer) return
    clearTimeout(this.pollTimer)
    this.pollTimer = null
  }

  private async runPoll(): Promise<void> {
    if (this.polling || this.waits.size === 0) return
    this.polling = true
    try {
      await this.probeNow()
    } finally {
      this.polling = false
    }
  }

  private formatSettledResult(info: FileAccessSettleInfo): CallToolResult {
    if (info.outcome === 'granted') {
      return resultPayload(
        'granted',
        'Full Disk Access is now enabled for Kettu. Retry accessing the original path(s).',
      )
    }
    if (info.outcome === 'copied' && info.copied && info.copied.length > 0) {
      const first = info.copied[0]!
      return resultPayload(
        'copied',
        `The user allowed reading "${first.name}". Read the read-only copy at "${first.copiedPath}" instead of the original path. Edits to this copy do not affect the original file.`,
        {
          path: first.copiedPath,
          copied: info.copied,
          readOnly: true,
        },
      )
    }
    return resultPayload(
      'declined',
      'The user did not grant file access. Stop trying to read these protected path(s) and explain what was blocked.',
    )
  }
}
