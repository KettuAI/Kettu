import { randomUUID } from 'node:crypto'
import type { BotSessionRef } from '@shared/bots'
import {
  harnessOf,
  threadFromSnapshot,
  type AgentId,
  type SessionView,
  type SlashCommand,
  type SessionProviderView,
} from '@shared/thread'
import { startModeIn, stripKettuToolSkills } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import type { SessionOptions, SessionTarget } from '../connection'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { pathKey, samePath } from '../paths'
import type { SessionRecord } from '../storage'
import { newTurnScope } from '../session-updates'
import type { Live } from './live'
import type { SessionTimings, SessionManagerDeps } from './deps'
import type { SessionManager } from '../sessions'

/** What it needs of the session manager. */
export interface CommandListsHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly commandProbeCache: Map<
    string,
    { agentId: AgentId; commands: SlashCommand[]; generation: number; observedAt: number }
  >
  readonly commandProbes: Map<string, Promise<SlashCommand[]>>
  readonly timings: SessionTimings
  readonly now: () => number
  stopped(): boolean
  closedView(record: SessionRecord): SessionView
  shouldIsolateOfficialClaude(agentId: AgentId): boolean
  shouldIsolateOfficialCodex(agentId: AgentId): boolean
  resolveInitialProvider(
    agentId: AgentId,
    explicit: SessionProviderView | null | undefined,
    options?: Record<string, string | boolean>,
  ): {
    provider: SessionProviderView | null
    explicitOfficial: boolean
    options: Record<string, string | boolean>
  }
  cachedCommandsOf(agentId: AgentId, folderKey?: string): SlashCommand[] | null
  recordCachedCommands(
    agentId: AgentId,
    commands: readonly SlashCommand[],
    folderKey?: string,
    options?: { onlyIfMissing?: boolean },
  ): void
  withToolSkillsForRecord(record: SessionRecord, commands: readonly SlashCommand[]): SlashCommand[]
  skillGenOf(agentId: AgentId): number
  /** The project a folder belongs to when it is another one of its folders. */
  projectOwnerOf(projectPath: string): string | undefined
  removeUnlisted(sessionId: string, runtime: AgentRuntime, acpSessionId: string): Promise<void>
}

/** The slash commands of a folder, asked of an agent and kept for a while. */
export class CommandLists {
  constructor(private readonly host: CommandListsHost) {}

  /**
   * Lists the agent's slash commands and skills for a folder (such as an uncreated Bot chat's
   * isolated workspace) without allocating a user-facing or prepared session. Reuses any live
   * session or fresh probe cache first, probes via a temporary unlisted session on cold start or
   * after skill changes, and always merges Kettu's dynamic `read_skill` tool skills.
   */
  async listCommandsForFolder(params: {
    agentId: AgentId
    projectPath: string
    model?: string | null
    bot?: BotSessionRef
  }): Promise<SlashCommand[]> {
    if (!this.host.deps.agents.has(params.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    }
    const status = this.host.deps.agents.status(params.agentId)
    if (status.disabled) return []

    let resolvedProvider: ReturnType<SessionManager['resolveInitialProvider']>
    try {
      resolvedProvider = this.host.resolveInitialProvider(
        params.agentId,
        undefined,
        params.model ? { model: params.model } : undefined,
      )
    } catch {
      resolvedProvider = { provider: null, explicitOfficial: false, options: {} }
    }

    const now = this.host.now()
    const owner = this.host.projectOwnerOf(params.projectPath)
    const draftRecord: SessionRecord = {
      id: `probe-${randomUUID()}`,
      agentId: params.agentId,
      acpSessionId: '',
      projectPath: params.projectPath,
      ...(owner ? { projectOwner: owner } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: params.bot ? 'bot_main' : 'user',
      ...(params.bot ? { bot: params.bot } : {}),
      description: null,
      branch: null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }

    const folderKey = pathKey(params.projectPath, this.host.deps.platform)
    const providerKey = resolvedProvider.provider?.providerId ?? ''
    const probeKey = `${params.agentId}\0${folderKey}\0${providerKey}`
    const gen = this.host.skillGenOf(params.agentId)

    for (const live of this.host.live.values()) {
      if (
        !live.closing &&
        live.connection !== null &&
        live.record.origin !== 'subagent' &&
        live.record.agentId === params.agentId &&
        live.commandsObserved &&
        live.commandsGeneration === gen &&
        !live.thread.session.projectConfigSkipped?.settings &&
        (live.record.provider?.providerId ?? '') === providerKey &&
        live.thread.session.commands.length > 0 &&
        samePath(live.record.projectPath, params.projectPath, this.host.deps.platform)
      ) {
        return this.host.withToolSkillsForRecord(
          draftRecord,
          stripKettuToolSkills(live.thread.session.commands),
        )
      }
    }

    const cachedProbe = this.host.commandProbeCache.get(probeKey)
    if (
      cachedProbe &&
      cachedProbe.generation === gen &&
      this.host.now() - cachedProbe.observedAt < this.host.timings.commandProbeTtlMs
    ) {
      return this.host.withToolSkillsForRecord(draftRecord, cachedProbe.commands)
    }

    // If a matching prepared session is already opening in this workspace, wait for it so cold
    // Bot blank-chat warm-up and slash-command loading share one agent subprocess.
    const openingPrepared = [...this.host.live.values()].find(
      (live) =>
        !live.closing &&
        live.prepared !== null &&
        live.record.origin !== 'subagent' &&
        live.record.agentId === params.agentId &&
        (live.record.provider?.providerId ?? '') === providerKey &&
        samePath(live.record.projectPath, params.projectPath, this.host.deps.platform),
    )
    if (openingPrepared?.prepared) {
      await openingPrepared.prepared.opening.catch(() => {})
      if (
        !openingPrepared.closing &&
        openingPrepared.connection !== null &&
        openingPrepared.commandsObserved &&
        openingPrepared.commandsGeneration === gen &&
        !openingPrepared.thread.session.projectConfigSkipped?.settings &&
        openingPrepared.thread.session.commands.length > 0
      ) {
        return this.host.withToolSkillsForRecord(
          draftRecord,
          stripKettuToolSkills(openingPrepared.thread.session.commands),
        )
      }
      const probeAfterPrepared = this.host.commandProbeCache.get(probeKey)
      if (
        probeAfterPrepared &&
        probeAfterPrepared.generation === gen &&
        this.host.now() - probeAfterPrepared.observedAt < this.host.timings.commandProbeTtlMs
      ) {
        return this.host.withToolSkillsForRecord(draftRecord, probeAfterPrepared.commands)
      }
    }

    const binaryMissing =
      status.state === 'not-installed' ||
      status.state === 'node-missing' ||
      status.state === 'node-outdated'
    const officialSignInBlocked = !resolvedProvider.provider && status.signIn === 'required'
    if (binaryMissing || officialSignInBlocked || this.host.stopped()) {
      const fallback = this.host.cachedCommandsOf(params.agentId, folderKey) ?? []
      return this.host.withToolSkillsForRecord(draftRecord, fallback)
    }

    let run = this.host.commandProbes.get(probeKey)
    if (!run) {
      const nextRun = this.host.deps.agents
        .whileOpening(
          params.agentId,
          this.probeCommandsForFolder(draftRecord, folderKey, probeKey, gen),
        )
        .finally(() => {
          if (this.host.commandProbes.get(probeKey) === nextRun) {
            this.host.commandProbes.delete(probeKey)
          }
        })
      this.host.commandProbes.set(probeKey, nextRun)
      run = nextRun
    }
    const native = await run
    return this.host.withToolSkillsForRecord(draftRecord, native)
  }

  private async probeCommandsForFolder(
    draftRecord: SessionRecord,
    folderKey: string,
    probeKey: string,
    genBefore: number,
  ): Promise<SlashCommand[]> {
    const { agentId, projectPath } = draftRecord
    const fallback = (): SlashCommand[] => this.host.cachedCommandsOf(agentId, folderKey) ?? []
    if (this.host.stopped()) return fallback()

    let providerLaunch: SessionOptions['providerLaunch']
    let runtime: AgentRuntime | null = null
    let openedSessionId: string | null = null
    let target: SessionTarget | null = null
    try {
      await this.host.deps.agentProviders?.ensureAddedAgentConfig?.(agentId)
      await this.host.deps.agentProviders?.ensureOpenCodeProviderCached?.(
        agentId,
        draftRecord.provider,
      )
      if (this.host.stopped()) return fallback()
      runtime = await this.host.deps.agents.ensureReady(agentId)
      if (this.host.stopped() || runtime.connection.isClosed) return fallback()
      if (!runtime.connection.unpromptedSessions && !runtime.init.capabilities.closeSession) {
        return fallback()
      }

      const reached = Boolean(
        this.host.deps.mcp && runtime.init.capabilities.mcpHttp && runtime.kettu,
      )
      const skills = (await this.host.deps.skills?.(draftRecord, reached)) ?? {}
      const harness = harnessOf(agentId)
      let officialProviderIsolation: boolean | undefined
      if (draftRecord.provider && this.host.deps.agentProviders) {
        const preparedLaunch = await this.host.deps.agentProviders.prepareSessionLaunch({
          agentId,
          providerId: draftRecord.provider.providerId,
          model: draftRecord.provider.model,
          projectTrusted: false,
        })
        providerLaunch = preparedLaunch.launch
      } else if (
        draftRecord.explicitOfficial === true &&
        harness === 'claude-code' &&
        this.host.shouldIsolateOfficialClaude(agentId)
      ) {
        officialProviderIsolation = true
      } else if (harness === 'codex' && this.host.shouldIsolateOfficialCodex(agentId)) {
        officialProviderIsolation = true
      }
      if (this.host.stopped() || runtime.connection.isClosed) return fallback()

      const probeAttach: SessionOptions = {
        ...skills,
        ...(providerLaunch ? { providerLaunch } : {}),
        ...(officialProviderIsolation ? { officialProviderIsolation } : {}),
      }
      const setup = await runtime.connection.newSession(projectPath, probeAttach)
      openedSessionId = setup.sessionId
      this.host.deps.prepared?.add({ agentId, acpSessionId: openedSessionId, cwd: projectPath })

      const probeThread = threadFromSnapshot({
        session: { ...this.host.closedView(draftRecord), status: 'starting' },
        entries: [],
        seq: 0,
      })
      const probeScope = newTurnScope()
      let counter = 0
      let observed: SlashCommand[] | null = null
      let resolveObserved: (() => void) | null = null
      const observedPromise = new Promise<void>((resolve) => {
        resolveObserved = resolve
      })

      target = {
        context: () => ({
          thread: probeThread,
          hasEntry: () => false,
          replaying: false,
          cancelling: false,
          scope: probeScope,
          now: this.host.now(),
          nextId: () => `probe-${++counter}`,
          sessionIdFor: () => null,
        }),
        apply: (output) => {
          for (const patch of output.patches) {
            if (patch.op === 'session.update' && Array.isArray(patch.changes.commands)) {
              observed = patch.changes.commands
              if (observed.length > 0) resolveObserved?.()
            }
          }
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        startMode: () => startModeIn(this.host.deps.settings(), agentId) ?? null,
      }

      runtime.connection.register(openedSessionId, target)
      if (!observed || (observed as SlashCommand[]).length === 0) {
        let timer: ReturnType<typeof setTimeout> | null = null
        await Promise.race([
          observedPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.host.timings.commandProbeWaitMs)
            timer.unref?.()
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
      }

      const found = observed as SlashCommand[] | null
      const native = found && found.length > 0 ? stripKettuToolSkills(found) : []
      if (native.length > 0) {
        this.host.recordCachedCommands(agentId, native, folderKey)
        if (this.host.skillGenOf(agentId) === genBefore) {
          this.host.commandProbeCache.set(probeKey, {
            agentId,
            commands: native,
            generation: genBefore,
            observedAt: this.host.now(),
          })
        }
        return native
      }
      const cached = fallback()
      if (this.host.skillGenOf(agentId) === genBefore) {
        this.host.commandProbeCache.set(probeKey, {
          agentId,
          commands: cached,
          generation: genBefore,
          observedAt: this.host.now(),
        })
      }
      return cached
    } catch (error) {
      if (!this.host.stopped()) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not probe slash commands for ${agentId} in ${projectPath}: ${agentError(error).message}`,
        )
      }
      return fallback()
    } finally {
      if (runtime && openedSessionId !== null) {
        if (target) runtime.connection.unregister(openedSessionId, target)
        await this.host.removeUnlisted(draftRecord.id, runtime, openedSessionId).catch(() => {})
        this.host.deps.prepared?.remove(agentId, openedSessionId)
      }
      providerLaunch?.bridgeLease?.release()
    }
  }
}
