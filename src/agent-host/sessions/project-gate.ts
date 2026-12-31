import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { ALREADY_ANSWERED, type Project } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import {
  harnessOf,
  type FromDevice,
  type Patch,
  type SessionSnapshot,
  type SessionView,
  type ProjectMcpDecision,
  type ProjectMcpEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { AgentConnection, ProjectHooksGate } from '../connection'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { canonicalizePath, folderName, pathKey } from '../paths'
import {
  sameProjectConfigSkipped,
  sortProjectConfigConsents,
  summarizeFolderConsent,
  type AllowProjectConfigResult,
  type ProjectConfigConsentRow,
  type ProjectConfigSkippedView,
  type TrustGeminiFolderResult,
} from '@shared/project-config-consent'
import type { ProjectDeclaredMcpServer, ProjectMcpOverview } from '@shared/project-mcp-view'
import {
  folderHandOff,
  folderServers,
  type FolderDeclared,
  type FolderNotice,
  type FolderServer,
  type FolderSettings,
} from '../project-settings'
import type { GateAction, GateDecision } from '../permission-gates'
import type { SessionRecord } from '../storage'
import type { ImageMode, StoredThread } from '../threads/model'
import type { FolderQuestion, FolderQuestions } from './folder-questions'
import type { Live, ProjectState, ProjectAsk } from './live'
import type { SessionManagerDeps } from './deps'
import {
  PROJECT_ALLOWED_REASON,
  PROJECT_CONFIG_CHANGED_REASON,
  GEMINI_FOLDER_TRUSTED_REASON,
} from './constants'
import { workDir } from './worktree-records'
import { buildProjectConfigSkipped, hookItem, MAX_SKIPPED_PREVIEW_FILES } from './project-config'

/** What it needs of the session manager. */
export interface ProjectGateHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly folderQuestions: FolderQuestions
  readonly releasing: Map<string, Promise<void>>
  recordOf(sessionId: string): SessionRecord
  has(sessionId: string): boolean
  worktreeProject(folder: string): string | null
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  nextId(live: Live, prefix?: string): string
  dropPrepared(live: Live, params?: { agentGone?: boolean }): Promise<void>
  revive(sessionId: string): Promise<Live>
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  ensureWhole(live: Live): Promise<void>
  open(sessionId: string, images?: ImageMode, digest?: boolean): Promise<SessionSnapshot>
  canReopen(live: Live): boolean
  detachStale(live: Live): Promise<void>
  holdReason(live: Live, options?: { ignorePromptSubmitHold?: boolean }): string | null
  refreshRelease(from: Live): void
  release(live: Live, why: string): void
  attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection>
  clearPromptPrefix(record: SessionRecord, scheduleSweep?: boolean): boolean
  setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    opts: { remember: boolean; fromBotLevel?: boolean; fromPendingSwitch?: boolean },
  ): Promise<void>
  gate(sessionId: string, action: GateAction): GateDecision
}

/** Whether a project's own hooks and servers may run, and asking the user about them. */
export class ProjectGate {
  /** The digest of what each session's notice last named. */
  private readonly projectNotices = new Map<string, string>()
  /** What Full access used of each session's folder without a card, as keys. */
  private readonly projectUsed = new Map<string, Set<string>>()

  constructor(private readonly host: ProjectGateHost) {}

  /**
   * What the session's folder declares for itself as this attach hands it on: the servers of its
   * files the user let start, which Kettu runs; whether the harness may load the folder's own
   * settings; and the names its files declare that the harness must not start itself. Whatever
   * nobody answered for waits for the user in the session's thread and stays held meanwhile.
   */
  async projectState(sessionId: string, record: SessionRecord): Promise<ProjectState> {
    const none: ProjectState = { servers: [], trusted: false, declared: [] }
    const read = this.host.deps.folderDeclared
    const answers = this.host.deps.projectMcp
    if (!read || !answers) return none
    const cwd = workDir(record)
    let declared: FolderDeclared
    try {
      declared = await read(cwd, record.agentId)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read what ${cwd} declares: ${(error as Error).message}`,
      )
      return none
    }
    const folder = await this.folderKey(cwd)
    const { settings } = declared
    const hooks = this.host.deps.projectHooks
    const answered =
      settings && hooks ? hooks.allowed(folder, settings.digest, settings.harness) : null
    const asked = folderHandOff(declared, (server) => answers.allowed(folder, server), answered)
    // Full access uses what nobody answered for in this session only, keeping the user's own
    // answers (a skip stays a skip) and leaving the folder's answer for other sessions unset.
    const direct =
      (asked.unanswered.length > 0 || asked.askSettings !== null) &&
      this.host.gate(sessionId, 'repo.config') === 'allow'
    // Trusting a folder or its instructions is the user's own call, which no mode makes for them.
    const heldSettings =
      direct && (asked.askSettings?.instructionsOnly || asked.askSettings?.folderTrust)
        ? asked.askSettings
        : null
    const usedSettings = heldSettings ? null : asked.askSettings
    const settingsAllowed = direct && settings && !heldSettings ? (answered ?? true) : answered
    const plan = direct
      ? folderHandOff(
          declared,
          (server) => answers.allowed(folder, server) ?? true,
          settingsAllowed,
        )
      : asked
    if (direct) {
      if (asked.unanswered.length > 0 || usedSettings) {
        this.recordProjectUsed(sessionId, {
          servers: asked.unanswered,
          settings: usedSettings,
          files: [
            ...asked.unanswered.flatMap((server) => server.files),
            ...(usedSettings?.files ?? []),
          ],
          selfRun: asked.selfRun,
        })
      }
      if (heldSettings) {
        this.askProject(sessionId, folder, {
          servers: [],
          settings: heldSettings,
          files: heldSettings.files,
        })
      }
    } else if (plan.unanswered.length > 0 || plan.askSettings) {
      this.askProject(sessionId, folder, {
        servers: plan.unanswered,
        settings: plan.askSettings,
        files: [
          ...plan.unanswered.flatMap((server) => server.files),
          ...(plan.askSettings?.files ?? []),
        ],
        selfRun: plan.selfRun,
      })
    }
    if (declared.notice) this.noticeProject(sessionId, declared.notice)
    const live = this.host.live.get(sessionId)
    if (live) {
      if (
        harnessOf(record.agentId) === 'claude-code' &&
        !hooks?.hasSkipped(folder, 'claude-code')
      ) {
        live.skippedClaudeHooks = false
      }
      this.setProjectConfigSkipped(
        live,
        buildProjectConfigSkipped(
          folder,
          plan.skippedServers,
          plan.skippedSettings,
          live.skippedClaudeHooks,
        ),
      )
    }
    return { servers: plan.servers, trusted: plan.trusted, declared: declared.harnessServers }
  }

  /**
   * Names, once in the session, what its folder makes a harness with no switch for it run on the
   * first message, which goes out as usual; again only once that changes.
   */
  private noticeProject(sessionId: string, notice: FolderNotice): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const shown = this.projectNotices.get(sessionId)
    if (shown === notice.digest) return
    const earlier = live.thread.order.some((id) => {
      const entry = live.thread.byId[id]
      return entry?.kind === 'project_mcp' && entry.notice === true
    })
    this.projectNotices.set(sessionId, notice.digest)
    // After a restart only a change shows it again.
    if (shown === undefined && earlier) return
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.host.nextId(live),
      servers: notice.servers,
      items: notice.items,
      files: notice.files,
      notice: true,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
  }

  /** Lets the user answer, in the session's thread, for the hooks its folder's settings declare. */
  projectHooksGate(sessionId: string): ProjectHooksGate | undefined {
    const answers = this.host.deps.projectHooks
    if (!answers) return undefined
    return {
      hold: async (cwd, hooks) => {
        const folder = await this.folderKey(cwd)
        const allowed = answers.allowed(folder, hooks.digest)
        if (allowed === null) {
          const ask: ProjectAsk = {
            servers: [],
            settings: {
              harness: 'claude-code',
              digest: hooks.digest,
              items: hooks.hooks.map(hookItem),
              files: [],
            },
            files: ['.claude/settings.json'],
          }
          // As in `projectState`: Full access uses them in this session only.
          if (this.host.gate(sessionId, 'repo.config') === 'allow') {
            const live = this.host.live.get(sessionId)
            if (live) live.skippedClaudeHooks = false
            this.recordProjectUsed(sessionId, ask)
            return false
          }
          this.askProject(sessionId, folder, ask)
        } else {
          const live = this.host.live.get(sessionId)
          if (live) {
            live.skippedClaudeHooks = allowed === false
            if (allowed === false) {
              const current = live.thread.session.projectConfigSkipped ?? null
              const files = [
                ...new Set([...(current?.files ?? []), '.claude/settings.json']),
              ].slice(0, MAX_SKIPPED_PREVIEW_FILES)
              this.setProjectConfigSkipped(live, {
                folder,
                settings: true,
                mcpCount: current?.folder === folder ? current.mcpCount : 0,
                ...(files.length > 0 ? { files } : {}),
              })
            }
          }
        }
        return allowed !== true
      },
      held: async (cwd, hooks) => {
        const allowed = answers.allowed(await this.folderKey(cwd), hooks.digest)
        return !(allowed ?? this.host.gate(sessionId, 'repo.config') === 'allow')
      },
    }
  }

  /**
   * The key the user's answers about a folder's MCP servers and hooks are kept by: a session's
   * worktree shares its project's, as switching branches in the project's folder would.
   */
  private async folderKey(folder: string): Promise<string> {
    const platform = this.host.deps.platform
    let canonical: string
    try {
      canonical = await canonicalizePath(folder, platform, realpath)
    } catch {
      canonical = folder
    }
    return pathKey(this.host.worktreeProject(canonical) ?? canonical, platform)
  }

  /**
   * Full access used what the session's folder declares that nobody answered for: the thread gets
   * the card's record line already answered, once per session for the same servers and settings.
   */
  private recordProjectUsed(sessionId: string, ask: ProjectAsk): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const key = [
      ...ask.servers.map((server) => server.digest).sort(),
      ask.settings?.digest ?? '',
    ].join('\0')
    // The folder's servers and Claude Code's hooks are recorded apart, each under its own key.
    const used = this.projectUsed.get(sessionId) ?? new Set<string>()
    if (used.has(key)) return
    this.projectUsed.set(sessionId, used.add(key))
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.host.nextId(live),
      servers: ask.servers.map(({ name, target }) => ({ name, target })),
      items: ask.settings?.items ?? [],
      files: [...new Set(ask.files)],
      ...(ask.selfRun && ask.selfRun.length > 0 ? { selfRun: ask.selfRun } : {}),
      decision: 'use',
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
  }

  /**
   * The session's folder declares servers or settings nobody answered for: one card asks the user
   * for the folder, taking up what a later start of the session finds too. A session started for
   * the user adds none for what another one's card already asks.
   */
  private askProject(sessionId: string, folder: string, ask: ProjectAsk): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const questions = this.host.folderQuestions
    const card = questions.get(sessionId)
    const open = card ? live.thread.byId[card.entryId] : undefined
    if (card?.folder === folder && open?.kind === 'project_mcp' && open.decision === null) {
      const known = new Set(card.servers.map((server) => server.digest))
      const added = ask.servers.filter((server) => !known.has(server.digest))
      const settings =
        ask.settings && ask.settings.digest !== card.settings?.digest ? ask.settings : null
      if (added.length === 0 && !settings) return
      const servers = [...card.servers, ...added.map(({ name, digest }) => ({ name, digest }))]
      questions.set(sessionId, {
        ...card,
        servers,
        ...(settings
          ? { settings: { harness: settings.harness, digest: settings.digest } }
          : undefined),
      })
      const selfRun = [...new Set([...(open.selfRun ?? []), ...(ask.selfRun ?? [])])]
      const changes = {
        servers: [...open.servers, ...added.map(({ name, target }) => ({ name, target }))],
        items: settings ? settings.items : (open.items ?? []),
        files: [...new Set([...(open.files ?? []), ...ask.files])],
        ...(selfRun.length > 0 ? { selfRun } : {}),
        ...(settings?.folderTrust ? { folderTrust: true } : {}),
        ...(open.instructions !== undefined || settings?.instructionsOnly
          ? {
              instructions:
                servers.length === 0 &&
                (settings ? settings.instructionsOnly === true : open.instructions === true),
            }
          : {}),
      }
      this.host.emit(live, [{ op: 'entry.update', id: card.entryId, changes }])
      return
    }
    if (questions.covered(sessionId, folder, ask)) return
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.host.nextId(live),
      servers: ask.servers.map(({ name, target }) => ({ name, target })),
      items: ask.settings?.items ?? [],
      files: [...new Set(ask.files)],
      ...(ask.selfRun && ask.selfRun.length > 0 ? { selfRun: ask.selfRun } : {}),
      ...(ask.settings?.instructionsOnly && ask.servers.length === 0 ? { instructions: true } : {}),
      ...(ask.settings?.folderTrust ? { folderTrust: true } : {}),
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    questions.set(sessionId, {
      entryId: entry.id,
      folder,
      cwd: workDir(live.record),
      servers: ask.servers.map(({ name, digest }) => ({ name, digest })),
      settings: ask.settings
        ? { harness: ask.settings.harness, digest: ask.settings.digest }
        : null,
    })
  }

  /** Takes up the questions that still waited when the app ended. */
  loadQuestions(): Promise<void> {
    return this.host.folderQuestions.load((question) => this.answered(question))
  }

  /** Whether the folder has an answer for everything a card asks. */
  private answered(question: FolderQuestion): boolean {
    const { projectMcp, projectHooks } = this.host.deps
    const { folder, servers, settings } = question
    return (
      servers.every((server) => (projectMcp?.allowed(folder, server) ?? null) !== null) &&
      (!settings ||
        (projectHooks?.allowed(folder, settings.digest, settings.harness) ?? null) !== null)
    )
  }

  /**
   * A session leaves memory. Its question waits on for one the list keeps, and goes unanswered with
   * a session nothing leads back to.
   */
  leave(live: Live): void {
    if (!this.host.records.has(live.id)) this.withdraw(live.id)
  }

  /** The session's card goes unanswered, as when it is archived: the folder's next start asks. */
  withdraw(sessionId: string): void {
    const question = this.host.folderQuestions.get(sessionId)
    if (!question) return
    this.host.folderQuestions.delete(sessionId)
    const live = this.host.live.get(sessionId)
    if (live) this.settleCard(live, question.entryId, { decision: 'timeout' })
  }

  /** Settles the unanswered card of a folder question dropped as stale, live or persisted. */
  settleStaleCard(sessionId: string, entryId: string, options?: { deferTouch?: boolean }): void {
    const live = this.host.live.get(sessionId)
    if (live && entryId in live.thread.byId) {
      this.settleCard(live, entryId, { decision: 'timeout' }, options)
      return
    }
    void this.settleStored(sessionId, entryId, { decision: 'timeout' })
  }

  private settleCard(
    live: Live,
    entryId: string,
    changes: Partial<Pick<ProjectMcpEntry, 'decision' | 'device'>>,
    options?: { deferTouch?: boolean },
  ): void {
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'project_mcp') return
    if (changes.decision === 'timeout' && entry.decision !== null) return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }], options)
  }

  /** Shows the answer on the card of a session that is not in memory, or holds only its end. */
  private async settleStored(
    sessionId: string,
    entryId: string,
    changes: Partial<Pick<ProjectMcpEntry, 'decision' | 'device'>>,
  ): Promise<void> {
    try {
      const record = this.host.recordOf(sessionId)
      if (!this.host.live.has(sessionId)) {
        const stored = await this.host.readThread(record, true)
        if (!stored) return
        if (changes.decision === 'timeout') {
          const answered = stored.entries.some(
            (item) =>
              item.entry.kind === 'project_mcp' &&
              item.entry.id === entryId &&
              item.entry.decision !== null,
          )
          if (answered) return
        }
      }
      const live = await this.host.revive(sessionId)
      if (!(entryId in live.thread.byId)) await this.host.ensureWhole(live)
      this.settleCard(live, entryId, changes)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not show the answer on a card of session ${sessionId}: ${(error as Error).message}`,
      )
    }
  }

  /**
   * A window's or a device's answer to a card holding its folder's own servers and settings. The
   * first one counts: it is kept for the folder, settles every card of the folder it answers in
   * full, and every session of the folder lets go of its agent once idle, so its next attach
   * takes up what the user allowed. The card of a session that left memory is answered the same.
   */
  async answerProjectMcp(
    sessionId: string,
    entryId: string,
    decision: ProjectMcpDecision,
    device?: FromDevice,
  ): Promise<void> {
    this.host.recordOf(sessionId)
    const card = this.host.folderQuestions.get(sessionId)
    let live = this.host.live.get(sessionId)
    if (card?.entryId === entryId) {
      if (!live) live = await this.host.revive(sessionId)
      if (!(entryId in live.thread.byId)) await this.host.ensureWhole(live)
    }
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'project_mcp') throw notFound(t('session.waiting.mcp.gone'))
    if (entry.decision !== null) {
      throw new HostError('not_found', t('session.waiting.mcp.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    const answers = this.host.deps.projectMcp
    // The answer is for what the card asked when it was given: a card that asks for something else
    // since, or that waits no more, takes none.
    if (
      card?.entryId !== entryId ||
      this.host.folderQuestions.get(sessionId) !== card ||
      !answers
    ) {
      throw notFound(t('session.waiting.mcp.gone'))
    }
    // Trust in a folder is for what it holds now, so a client that offers more still gives that.
    if (entry.folderTrust && decision === 'all') decision = 'use'
    answers.answer(card.folder, card.servers, decision)
    if (card.settings) {
      this.host.deps.projectHooks?.answer(
        card.folder,
        card.settings.digest,
        decision,
        card.settings.harness,
      )
    }
    const changes = { decision, ...(device ? { device } : {}) }
    for (const [id, other] of this.host.folderQuestions.ofFolder(card.folder)) {
      if (!this.answered(other)) continue
      this.host.folderQuestions.delete(id)
      const otherLive = this.host.live.get(id)
      if (otherLive && other.entryId in otherLive.thread.byId) {
        this.settleCard(otherLive, other.entryId, changes)
      } else {
        void this.settleStored(id, other.entryId, changes)
      }
    }
    this.host.deps.onProjectConfigConsentsChanged?.({ folder: card.folder, action: 'answer' })
    void this.refreshFolderSkippedState(card.folder)
    if (decision !== 'skip') void this.reattachFolder(card.folder)
  }

  /** Lists all folders with recorded project config authorization decisions for Settings. */
  listProjectConfigConsents(
    projects: readonly Pick<Project, 'path' | 'name' | 'folders'>[],
  ): ProjectConfigConsentRow[] {
    const mcpFolders = this.host.deps.projectMcp?.snapshot() ?? {}
    const hooksFolders = this.host.deps.projectHooks?.snapshot() ?? {}
    const allFolders = new Set([...Object.keys(mcpFolders), ...Object.keys(hooksFolders)])
    if (allFolders.size === 0) return []

    const platform = this.host.deps.platform
    const projectByKey = new Map<string, { path: string; name: string }>()
    for (const project of projects) {
      const mainKey = pathKey(project.path, platform)
      if (!projectByKey.has(mainKey)) {
        projectByKey.set(mainKey, { path: project.path, name: project.name })
      }
    }
    for (const project of projects) {
      for (const extra of project.folders ?? []) {
        const extraKey = pathKey(extra, platform)
        if (!projectByKey.has(extraKey)) {
          projectByKey.set(extraKey, { path: extra, name: folderName(extra, platform) })
        }
      }
    }

    const rows: ProjectConfigConsentRow[] = []
    for (const folder of allFolders) {
      const summary = summarizeFolderConsent(
        Object.hasOwn(mcpFolders, folder) ? mcpFolders[folder] : undefined,
        Object.hasOwn(hooksFolders, folder) ? hooksFolders[folder] : undefined,
      )
      if (!summary) continue
      const matched = projectByKey.get(folder)
      const displayPath = matched?.path ?? folder
      const displayName = matched?.name ?? folderName(displayPath, platform)
      rows.push({
        folder,
        path: displayPath,
        name: displayName,
        ...summary,
      })
    }
    return sortProjectConfigConsents(rows)
  }

  /**
   * Reads the MCP servers declared by `projectPath`'s own config files (`.mcp.json`, etc.) along
   * with their recorded `#4367` authorization decisions. Secret values are stripped before returning.
   */
  async inspectProjectMcp(projectPath: string): Promise<ProjectMcpOverview> {
    const platform = this.host.deps.platform
    const pathApi = platform === 'win32' ? path.win32 : path.posix
    const folder = await this.folderKey(projectPath)
    const root = pathApi.resolve(projectPath)
    let servers: FolderServer[] = []
    try {
      servers = await folderServers(root, platform)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read project MCP files in ${root}: ${(error as Error).message}`,
      )
    }
    const answers = this.host.deps.projectMcp
    const declared: ProjectDeclaredMcpServer[] = servers.map((server) => {
      const decision = answers?.peekAllowed(folder, server) ?? null
      const primaryFile = server.files[0] ?? '.mcp.json'
      return {
        name: server.name,
        target: server.target,
        files: [...server.files],
        filePath: pathApi.resolve(root, primaryFile),
        consent: decision === true ? 'allowed' : decision === false ? 'skipped' : 'pending',
      }
    })
    const mcpFolders = answers?.snapshot() ?? {}
    const hooksFolders = this.host.deps.projectHooks?.snapshot() ?? {}
    const summary = summarizeFolderConsent(
      Object.hasOwn(mcpFolders, folder) ? mcpFolders[folder] : undefined,
      Object.hasOwn(hooksFolders, folder) ? hooksFolders[folder] : undefined,
    )
    return {
      folder,
      declared,
      consentStatus: summary?.status ?? null,
    }
  }

  /** Switches previously skipped project config decisions in `folder` to allowed and reattaches. */
  allowProjectConfigFolder(folder: string): void {
    const key = pathKey(folder, this.host.deps.platform)
    const mcpChanged = this.host.deps.projectMcp?.allowSkipped(key) === true
    const hooksChanged = this.host.deps.projectHooks?.allowSkipped(key) === true
    if (!mcpChanged && !hooksChanged) return
    this.host.deps.onProjectConfigConsentsChanged?.({ folder: key, action: 'allow' })
    void this.refreshFolderSkippedState(key)
    void this.reattachFolder(key, { reason: PROJECT_ALLOWED_REASON })
  }

  /** Resets all recorded project config authorization decisions for `folder` so next attach asks fresh. */
  resetProjectConfigFolder(folder: string): void {
    const key = pathKey(folder, this.host.deps.platform)
    const mcpChanged = this.host.deps.projectMcp?.reset(key) === true
    const hooksChanged = this.host.deps.projectHooks?.reset(key) === true
    if (!mcpChanged && !hooksChanged) return
    this.host.deps.onProjectConfigConsentsChanged?.({ folder: key, action: 'reset' })
    void this.refreshFolderSkippedState(key)
    void this.reattachFolder(key, { reason: PROJECT_CONFIG_CHANGED_REASON })
  }

  /**
   * One-click allow & reload from a session's skipped-config banner: allows skipped decisions for
   * the session's folder, clears the notice, and releases/reopens the session so project config loads.
   */
  async allowSessionProjectConfig(sessionId: string): Promise<AllowProjectConfigResult> {
    const record = this.host.recordOf(sessionId)
    const cwd = workDir(record)
    const folder = await this.folderKey(cwd)
    const answers = this.host.deps.projectMcp
    const hooks = this.host.deps.projectHooks

    let changed = false
    if (this.host.deps.folderDeclared && answers) {
      try {
        const declared = await this.host.deps.folderDeclared(cwd, record.agentId)
        const skippedServers = declared.servers.filter(
          (server) => answers.allowed(folder, server) === false,
        )
        if (skippedServers.length > 0) {
          answers.answer(folder, skippedServers, 'use')
          changed = true
        }
        if (
          declared.settings &&
          hooks &&
          hooks.allowed(folder, declared.settings.digest, declared.settings.harness) === false
        ) {
          hooks.answer(folder, declared.settings.digest, 'use', declared.settings.harness)
          changed = true
        }
      } catch {
        // Fall through to stored-decision flip below.
      }
    }
    if (answers?.allowSkipped(folder)) changed = true
    if (hooks?.allowSkipped(folder)) changed = true

    if (changed) this.host.deps.onProjectConfigConsentsChanged?.({ folder, action: 'allow' })
    await this.refreshFolderSkippedState(folder)
    void this.reattachFolder(folder, {
      reason: PROJECT_ALLOWED_REASON,
      excludeSessionId: sessionId,
    })

    const live = this.host.live.get(sessionId)
    if (!live || !live.connection) return { reloaded: true }
    if (!this.host.canReopen(live)) return { reloaded: false }
    if (this.host.holdReason(live) !== null) {
      live.releaseAfterIdle = PROJECT_ALLOWED_REASON
      this.host.refreshRelease(live)
      return { reloaded: false, pending: true }
    }
    const reopenNow = live.thread.order.length === 0
    this.host.release(live, PROJECT_ALLOWED_REASON)
    await this.host.releasing.get(live.id)
    if (reopenNow && this.host.has(sessionId)) {
      await this.host.open(sessionId).catch(() => {})
    }
    return { reloaded: true }
  }

  /**
   * Marks the current Gemini CLI session's folder as `TRUST_FOLDER` in Gemini CLI's
   * `trustedFolders.json`, reattaches the session (or queues idle release if mid-turn), and
   * optionally retries applying a permission mode option once reattached.
   */
  async trustGeminiFolder(
    sessionId: string,
    retryOption?: { optionId: string; value: string | boolean },
  ): Promise<TrustGeminiFolderResult> {
    const record = this.host.recordOf(sessionId)
    if (harnessOf(record.agentId) !== 'gemini') {
      throw new HostError('invalid_params', 'Folder trust is only supported for Gemini CLI.')
    }
    if (!this.host.deps.trustGeminiFolder) {
      throw new HostError('invalid_params', 'Gemini CLI folder trust is unavailable on this host.')
    }
    const cwd = workDir(record)
    const trustedFolder = await this.host.deps.trustGeminiFolder(record.agentId, cwd)
    const folder = await this.folderKey(cwd)
    void this.reattachFolder(folder, {
      reason: GEMINI_FOLDER_TRUSTED_REASON,
      excludeSessionId: sessionId,
      harness: 'gemini',
    })

    const live = this.host.live.get(sessionId)
    if (!live || !live.connection) {
      let modeApplied = false
      if (retryOption) {
        await this.host.setConfigOptionInternal(
          sessionId,
          retryOption.optionId,
          retryOption.value,
          {
            remember: true,
          },
        )
        modeApplied = true
      }
      return { folder: trustedFolder, reloaded: true, ...(retryOption ? { modeApplied } : {}) }
    }
    if (this.host.holdReason(live) !== null) {
      live.releaseAfterIdle = GEMINI_FOLDER_TRUSTED_REASON
      this.host.refreshRelease(live)
      return { folder: trustedFolder, reloaded: false, pending: true, modeApplied: false }
    }
    if (!this.host.canReopen(live)) {
      return { folder: trustedFolder, reloaded: false, modeApplied: false }
    }

    const targetMode =
      retryOption && typeof retryOption.value === 'string' ? retryOption.value : undefined
    const emptyUnsaved = !live.saved && live.thread.order.length === 0
    await this.host.detachStale(live)
    if (live.closing || this.host.live.get(sessionId) !== live) {
      return { folder: trustedFolder, reloaded: false, modeApplied: false }
    }
    if (emptyUnsaved) {
      if (live.prepared && live.record.acpSessionId) {
        this.host.deps.prepared?.remove(live.record.agentId, live.record.acpSessionId)
      }
      live.record.acpSessionId = ''
      this.host.clearPromptPrefix(live.record)
    }
    await this.host.attachClosed(live, targetMode)
    if (live.closing || this.host.live.get(sessionId) !== live) {
      return { folder: trustedFolder, reloaded: false, modeApplied: false }
    }
    let modeApplied = false
    if (retryOption) {
      await this.host.setConfigOptionInternal(sessionId, retryOption.optionId, retryOption.value, {
        remember: true,
      })
      modeApplied = true
    }
    return { folder: trustedFolder, reloaded: true, ...(retryOption ? { modeApplied } : {}) }
  }

  hasAnySkippedProjectConfig(): boolean {
    return (
      this.host.deps.projectMcp?.hasAnySkipped() === true ||
      this.host.deps.projectHooks?.hasAnySkipped() === true
    )
  }

  setProjectConfigSkipped(live: Live, next: ProjectConfigSkippedView | null): void {
    const current = live.thread.session.projectConfigSkipped ?? null
    if (sameProjectConfigSkipped(current, next)) return
    this.host.update(live, { projectConfigSkipped: next })
  }

  async computeProjectConfigSkipped(
    record: SessionRecord,
    live?: Live,
  ): Promise<ProjectConfigSkippedView | null> {
    if (!this.hasAnySkippedProjectConfig()) return null
    const answers = this.host.deps.projectMcp
    const hooks = this.host.deps.projectHooks
    const cwd = workDir(record)
    let folder: string
    try {
      folder = await this.folderKey(cwd)
    } catch {
      return null
    }
    const hasMcpSkipped = answers?.hasSkipped(folder) === true
    const hasHooksSkipped = hooks?.hasSkipped(folder) === true
    if (!hasMcpSkipped && !hasHooksSkipped) return null
    const harness = harnessOf(record.agentId)
    const claudeHooksSkipped =
      harness === 'claude-code' &&
      (live?.skippedClaudeHooks === true ||
        (!live?.connection && hooks?.hasSkipped(folder, 'claude-code') === true))
    let skippedServers: FolderServer[] = []
    let skippedSettings: FolderSettings | null = null
    if (this.host.deps.folderDeclared && answers) {
      try {
        const declared = await this.host.deps.folderDeclared(cwd, record.agentId)
        const settingsAllowed =
          declared.settings && hooks
            ? hooks.allowed(folder, declared.settings.digest, declared.settings.harness)
            : null
        const plan = folderHandOff(
          declared,
          (server) => answers.allowed(folder, server),
          settingsAllowed,
        )
        skippedServers = plan.skippedServers
        skippedSettings = plan.skippedSettings
      } catch {
        // Ignore transient folder scan errors when computing the non-blocking banner hint.
      }
    }
    return buildProjectConfigSkipped(folder, skippedServers, skippedSettings, claudeHooksSkipped)
  }

  private async refreshFolderSkippedState(folder: string): Promise<void> {
    for (const live of [...this.host.live.values()]) {
      let key: string
      try {
        key = await this.folderKey(workDir(live.record))
      } catch {
        continue
      }
      if (key !== folder || !this.host.live.has(live.id)) continue
      if (
        harnessOf(live.record.agentId) === 'claude-code' &&
        !this.host.deps.projectHooks?.hasSkipped(folder, 'claude-code')
      ) {
        live.skippedClaudeHooks = false
      }
      const next = await this.computeProjectConfigSkipped(live.record, live)
      if (this.host.live.get(live.id) === live) this.setProjectConfigSkipped(live, next)
    }
  }

  /** 项目设置授权变更后，丢弃同目录未采纳的预热草稿，并让同目录其余会话空闲后重新挂载。 */
  private async reattachFolder(
    folder: string,
    options?: { reason?: string; excludeSessionId?: string; harness?: HarnessId },
  ): Promise<void> {
    const reason = options?.reason ?? PROJECT_ALLOWED_REASON
    for (const live of [...this.host.live.values()]) {
      if (live.id === options?.excludeSessionId) continue
      if (options?.harness && harnessOf(live.record.agentId) !== options.harness) continue
      const isDraft = Boolean(live.prepared && !live.prepared.adopting)
      if (!isDraft && (live.prepared || !live.connection || !this.host.canReopen(live))) continue
      let key: string
      try {
        key = await this.folderKey(workDir(live.record))
      } catch {
        continue
      }
      if (key !== folder || !this.host.live.has(live.id)) continue
      if (live.prepared) {
        if (!live.prepared.adopting) void this.host.dropPrepared(live).catch(() => {})
        continue
      }
      live.releaseAfterIdle = reason
      this.host.refreshRelease(live)
    }
  }
}
