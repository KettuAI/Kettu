import path from 'node:path'
import type { SessionSummary } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import type { BotWorkRequestState } from '../bots/work-session-requests'
import type { AnsweredServer } from '../project-mcp'
import { JsonFile, type LogFn, type SessionRecord } from '../storage'
import type { Live, ProjectAsk } from './live'
import { isUnusedImport } from './past-requests'
import { workDir } from './worktree-records'

/** What a session's card asks about its folder, until the user answers it. */
export interface FolderQuestion {
  entryId: string
  /** The key the answer is kept by. */
  folder: string
  /** Where the session worked when it asked; elsewhere the question is about another folder. */
  cwd: string
  servers: AnsweredServer[]
  settings: { harness: HarnessId; digest: string } | null
}

export interface FolderQuestionsFile {
  version: 1
  sessions: Record<string, FolderQuestion>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

function questionOf(value: unknown): FolderQuestion | null {
  if (!isRecord(value) || !isText(value.entryId) || !isText(value.folder) || !isText(value.cwd)) {
    return null
  }
  const { settings } = value
  if (!Array.isArray(value.servers)) return null
  const servers: AnsweredServer[] = []
  for (const server of value.servers) {
    if (!isRecord(server) || !isText(server.name) || !isText(server.digest)) return null
    servers.push({ name: server.name, digest: server.digest })
  }
  let asked: FolderQuestion['settings'] = null
  if (settings !== null) {
    if (!isRecord(settings) || !isText(settings.harness) || !isText(settings.digest)) return null
    asked = { harness: settings.harness as HarnessId, digest: settings.digest }
  }
  if (servers.length === 0 && !asked) return null
  return {
    entryId: value.entryId,
    folder: value.folder,
    cwd: value.cwd,
    servers,
    settings: asked,
  }
}

export function parseFolderQuestionsFile(
  data: Record<string, unknown>,
): FolderQuestionsFile | string {
  if (!isRecord(data.sessions)) return 'sessions is not an object'
  const sessions: FolderQuestionsFile['sessions'] = {}
  for (const [id, value] of Object.entries(data.sessions)) {
    // One that does not read is dropped: the session's next start asks again.
    const question = questionOf(value)
    if (question) sessions[id] = question
  }
  return { version: 1, sessions }
}

export function folderQuestionsFile(stateDir: string, log: LogFn): JsonFile<FolderQuestionsFile> {
  return new JsonFile<FolderQuestionsFile>({
    file: path.join(stateDir, 'folder-questions.json'),
    version: 1,
    migrations: {},
    parse: parseFolderQuestionsFile,
    empty: () => ({ version: 1, sessions: {} }),
    log,
    debounceMs: 0,
  })
}

/** What it needs of the session manager. */
export interface FolderQuestionsHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  botWorkRequestState?(sessionId: string): BotWorkRequestState
  /** Whether the session has a running turn or is opening work, so its fresh question is not stale. */
  botWorkSessionActive?(sessionId: string): boolean
  /** Settles the live card of a question that turned out stale. */
  settleStaleCard?(sessionId: string, entryId: string, options?: { deferTouch?: boolean }): void
  touch(sessionId: string): void
}

/** The user's own sessions and Bots' chats; any other one was started for them. */
const openedByUser = (record: SessionRecord): boolean =>
  (record.origin === 'user' || record.origin === 'bot_main') &&
  record.startedBy === undefined &&
  record.remoteStartedBy === undefined

/**
 * The questions about folders that wait for the user, by the session whose thread holds the card.
 * They outlive the session's time in memory and the app, and allow nothing by themselves.
 */
export class FolderQuestions {
  private readonly open = new Map<string, FolderQuestion>()
  private pruning = false
  private pendingAll = false
  private readonly pendingIds = new Set<string>()

  constructor(
    private readonly host: FolderQuestionsHost,
    private readonly file: JsonFile<FolderQuestionsFile>,
  ) {}

  /** Takes up what still waits; `answered` tells one the folder has an answer for by now. */
  async load(answered: (question: FolderQuestion) => boolean): Promise<void> {
    const { sessions } = await this.file.load()
    const stale: [string, FolderQuestion][] = []
    for (const [id, question] of Object.entries(sessions)) {
      const record = this.host.records.get(id)
      if (!record || record.archivedAt !== undefined) continue
      if (this.staleBotWork(id, record)) {
        stale.push([id, question])
        continue
      }
      if (workDir(record) !== question.cwd || answered(question)) continue
      this.open.set(id, question)
    }
    if (this.open.size !== Object.keys(sessions).length) this.save()
    for (const [id, question] of stale) {
      this.host.settleStaleCard?.(id, question.entryId, { deferTouch: true })
      this.host.touch(id)
    }
  }

  /** The pending questions of Bot work sessions, to verify against the Bots ledger once loaded. */
  botWorkSessionIds(): string[] {
    const ids: string[] = []
    for (const id of this.open.keys()) {
      if (this.recordOf(id)?.origin === 'bot_work') ids.push(id)
    }
    return ids
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  get(sessionId: string): FolderQuestion | undefined {
    return this.open.get(sessionId)
  }

  /** The entry of the card that waits in the session's thread. */
  entryOf(sessionId: string): string | undefined {
    return this.open.get(sessionId)?.entryId
  }

  ofFolder(folder: string): [string, FolderQuestion][] {
    const questions: [string, FolderQuestion][] = []
    for (const [id, question] of this.open) {
      if (question.folder === folder) questions.push([id, question])
    }
    return questions
  }

  set(sessionId: string, question: FolderQuestion): void {
    this.open.set(sessionId, question)
    this.save()
    this.touchFrom(sessionId)
  }

  delete(sessionId: string): boolean {
    if (!this.open.delete(sessionId)) return false
    this.save()
    this.touchFrom(sessionId)
    return true
  }

  /** Where a card waits: in the session itself, or only below, in one started from it. */
  asks(sessionId: string): SessionSummary['folderAsk'] {
    if (this.open.has(sessionId) && this.shown(sessionId)) return 'here'
    for (const id of this.open.keys()) {
      if (this.shown(id) && this.starters(id).includes(sessionId)) return 'below'
    }
    return undefined
  }

  private staleBotWork(sessionId: string, record: SessionRecord): boolean {
    if (record.origin !== 'bot_work') return false
    if (this.host.botWorkSessionActive?.(sessionId)) return false
    const state = this.host.botWorkRequestState?.(sessionId)
    if (state === 'active') return false
    return state === 'terminal' || record.worktree?.removed !== undefined
  }

  /** Drops stale Bot work questions in one batch and settles their live cards without re-touching. */
  pruneStale(sessionIds?: readonly string[]): readonly string[] {
    if (this.pruning) {
      if (sessionIds) for (const id of sessionIds) this.pendingIds.add(id)
      else this.pendingAll = true
      return []
    }
    this.pruning = true
    const touched = new Set<string>()
    try {
      for (const id of this.drainOnce(sessionIds)) touched.add(id)
      while (this.pendingAll || this.pendingIds.size > 0) {
        const next = this.pendingAll ? undefined : [...this.pendingIds]
        this.pendingAll = false
        this.pendingIds.clear()
        for (const id of this.drainOnce(next)) touched.add(id)
      }
    } finally {
      this.pruning = false
    }
    return [...touched]
  }

  private drainOnce(sessionIds?: readonly string[]): Set<string> {
    const touched = new Set<string>()
    const candidates = sessionIds ? [...new Set(sessionIds)] : [...this.open.keys()]
    const stale: [string, FolderQuestion][] = []
    for (const sessionId of candidates) {
      const question = this.open.get(sessionId)
      if (!question) continue
      const record = this.recordOf(sessionId)
      if (record && this.staleBotWork(sessionId, record)) stale.push([sessionId, question])
    }
    if (stale.length === 0) return touched
    for (const [sessionId] of stale) this.open.delete(sessionId)
    this.save()
    for (const [sessionId, question] of stale) {
      this.host.settleStaleCard?.(sessionId, question.entryId, { deferTouch: true })
      touched.add(sessionId)
      for (const starter of this.starters(sessionId)) touched.add(starter)
    }
    for (const sessionId of touched) this.host.touch(sessionId)
    return touched
  }

  /**
   * Whether a session started for the user leaves `ask` to a card that waits elsewhere, so that
   * several of them ask once. One the user opened always has the card in front of them.
   */
  covered(sessionId: string, folder: string, ask: ProjectAsk): boolean {
    const record = this.recordOf(sessionId)
    if (!record || openedByUser(record)) return false
    return this.ofFolder(folder).some(([id, question]) => {
      const holder = this.recordOf(id)
      if (id === sessionId || !holder || !this.shown(id)) return false
      // Concurrent Bot work sessions each keep their own card so one ending cannot drop another's.
      if (record.origin === 'bot_work' && holder.origin === 'bot_work') return false
      // A routine's or a workflow's session is listed apart, so only its like leaves it to that.
      if (
        holder.origin !== 'user' &&
        holder.origin !== 'bot_main' &&
        holder.origin !== record.origin
      ) {
        return false
      }
      return (
        ask.servers.every(({ digest }) => question.servers.some((s) => s.digest === digest)) &&
        (!ask.settings ||
          (ask.settings.digest === question.settings?.digest &&
            ask.settings.harness === question.settings.harness))
      )
    })
  }

  /** Whether the card waits where the user can come to it: listed, in use, and in the thread. */
  private shown(sessionId: string): boolean {
    const question = this.open.get(sessionId)
    const record = this.recordOf(sessionId)
    if (!question || !record || record.archivedAt !== undefined) return false
    const live = this.host.live.get(sessionId)
    // Nothing needs the folder until the user goes on with it; the card stays unanswered till then.
    if (isUnusedImport(record, live)) return false
    if (!live) return true
    return (
      !live.prepared &&
      (question.entryId in live.thread.byId || live.positions.has(question.entryId))
    )
  }

  private recordOf(sessionId: string): SessionRecord | undefined {
    return this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
  }

  /** The sessions above one, from the one that started it up. */
  private starters(sessionId: string): string[] {
    const above: string[] = []
    let record = this.recordOf(sessionId)
    while (record) {
      const id: string | null = record.startedBy ?? record.parentId
      if (id === null || id === sessionId || above.includes(id)) break
      above.push(id)
      record = this.recordOf(id)
    }
    return above
  }

  private touchFrom(sessionId: string): void {
    for (const id of [sessionId, ...this.starters(sessionId)]) this.host.touch(id)
  }

  private save(): void {
    this.file.save({ version: 1, sessions: Object.fromEntries(this.open) })
  }
}
