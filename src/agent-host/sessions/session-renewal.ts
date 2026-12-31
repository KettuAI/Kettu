// Starting an agent's session anew when it is gone.

import { type Patch, type SessionView, harnessOf, type ConfigOption } from '@shared/thread'
import { parseCodexResumeProviderError } from '../codex/connection'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { managedProviderKey } from '../providers/backup'
import { agentEntryBefore } from '../artifacts/entries'
import { isValueOf } from '../agent-options'
import type { AgentRuntime } from '../agent-manager/deps'
import {
  type AgentConnection,
  type SessionOptions,
  type SessionSetup,
  AgentRequestError,
} from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { samePath } from '../paths'
import { type ResumeFailure, resumeFailure } from '../resume-failure'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import { newTurnScope } from '../session-updates'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { sessionGoneNotice } from './notices'
import { RECOVERED_CARRY_ID } from './fork'
import { modelOf } from './usage-values'
import type { SideSessions } from './side-sessions'
import type { UpstreamTitles } from './upstream-titles'
import type { ProviderPins } from './provider-pins'
import type { OmpFallback } from './omp-fallback'
import type { FrozenPrefixes } from './frozen-prefixes'

/** What it needs of the session manager. */
export interface SessionRenewalHost {
  readonly frozenPrefixes: FrozenPrefixes
  readonly deps: SessionManagerDeps
  readonly providerPins: ProviderPins
  readonly records: Map<string, SessionRecord>
  readonly ompFallback: OmpFallback
  readonly sides: SideSessions
  readonly upstreamTitles: UpstreamTitles
  hasNeverAnswered(live: Live): boolean
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void
  save(live: Live): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  nextId(live: Live, prefix?: string): string
  isGone(options: Live, error: unknown): boolean
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  loadQuietly(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
  ): Promise<SessionSetup>
  update(live: Live, changes: Partial<SessionView>): void
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  removeUnlisted(sessionId: string, runtime: AgentRuntime, acpSessionId: string): Promise<void>
}

/** Renews a session whose agent no longer has it. */
export class SessionRenewal {
  constructor(private readonly host: SessionRenewalHost) {}

  /**
   * Opens a new session of the agent in place of one it no longer has. The next prompt takes the
   * conversation Kettu saved along, and the thread says so. The old session stays the record's
   * until the new one is open.
   */
  async renewGone(
    failed: {
      live: Live
      connection: AgentConnection
      attach: SessionOptions
      runtime: AgentRuntime
      resolvedCwd: string | undefined
      error: unknown
      moved: ResumeFailure | null
    },
    recoverHistory = true,
  ): Promise<Awaited<ReturnType<SessionRenewal['renew']>>> {
    const { live, connection, attach, runtime, resolvedCwd, error, moved } = failed
    const { record } = live
    const checked = live.startOver ? error : this.otherConfig(live, error)
    if (checked !== error) throw checked
    const unanswered = this.host.hasNeverAnswered(live)
    if (!unanswered && !recoverHistory) throw error
    const said = moved === null && resumeFailure(record.agentId, record.acpSessionId, error)
    const freshAttach = await this.host.frozenPrefixes.freshAttachForRenew(live, runtime, attach, {
      preservePromptPrefix: moved !== null,
    })
    let setup: Awaited<ReturnType<SessionRenewal['renew']>>
    try {
      setup = await this.renew(live, connection, freshAttach, runtime, resolvedCwd)
    } catch (renewErr) {
      freshAttach.providerLaunch?.bridgeLease?.release()
      throw renewErr
    }
    this.host.adoptBridgeLease(live, freshAttach.providerLaunch)
    if (unanswered && !record.carry) return setup
    record.carry = { ...(record.carry ?? { entryId: RECOVERED_CARRY_ID }), fromTurn: 1 }
    this.host.save(live)
    this.host.deps.diagnostics.log(
      'warn',
      `Session ${live.id} (${record.agentId}): history missing on resume; renewed with carried context`,
    )
    if (said === 'missing') {
      const notice = sessionGoneNotice(this.host.deps.agents.name(record.agentId))
      const after = agentEntryBefore(live.thread)
      this.host.emit(live, [
        {
          op: 'entry.add',
          entry: { kind: 'notice', id: this.host.nextId(live), ...notice, after },
        },
      ])
    }
    return setup
  }

  /** What a failed resume says of a session whose project got another folder; null for any other. */
  movedResume(live: Live, error: unknown): ResumeFailure | null {
    const { record } = live
    if (!record.folderMoved) return null
    if (live.startOver) return 'missing'
    return resumeFailure(record.agentId, record.acpSessionId, error)
  }

  /**
   * An agent that does not have the session, while it runs with another configuration folder
   * than the session was started with, likely keeps it in that folder: the error names it.
   */
  otherConfig(live: Live, error: unknown): unknown {
    if (!(error instanceof AgentRequestError) || !this.host.isGone(live, error)) return error
    const { agentId, configDir } = live.record
    const running = this.host.deps.agents.runningConfig(agentId)
    const started = configDir ?? this.host.deps.agents.environmentConfig(agentId)
    if (!running || !started || samePath(started, running.folder, this.host.deps.platform))
      return error
    return new HostError('agent_error', t('session.otherConfigFolder', { path: started }), {
      code: error.code,
    })
  }

  /** Notes the configuration folder picked for the agent a session was just made in. */
  stampConfig(record: SessionRecord): void {
    const chosen = this.host.deps.agents.runningConfig(record.agentId)?.chosen ?? null
    if (chosen) record.configDir = chosen
    else delete record.configDir
  }

  /** `session/new` in place of a session the agent does not have; the thread stays as it is. */
  async recoverCodexAttachProviderError(params: {
    live: Live
    runtime: AgentRuntime
    connection: AgentConnection
    attach: SessionOptions
    error: unknown
    resolvedCwd?: string
    useLoad: boolean
  }): Promise<{
    setup: SessionSetup
    attach: SessionOptions
    providerLaunch?: SessionOptions['providerLaunch']
    renewed: boolean
  } | null> {
    const { live, runtime, connection, attach, error, resolvedCwd, useLoad } = params
    const { record } = live
    if (harnessOf(record.agentId) !== 'codex') return null
    const parsed = parseCodexResumeProviderError(error)
    if (!parsed) return null

    const diskProvider = parsed.kind === 'missing' ? parsed.modelProvider : parsed.from
    const wantedProvider = record.provider
      ? managedProviderKey(record.provider.providerId)
      : record.explicitOfficial === true
        ? 'openai'
        : null
    const cwd = resolvedCwd ?? (await this.host.cwdOf(live))
    const resumeOrLoad = (nextAttach: SessionOptions): Promise<SessionSetup> =>
      useLoad
        ? this.host.loadQuietly(live, connection, nextAttach)
        : connection.resumeSession(record.acpSessionId, cwd, nextAttach)

    // Session did not target a different provider: restore its original provider inline from
    // Kettu's store (for kettu_<id>) or preserve its original model_provider across config.toml
    // edits without drifting or overwriting record.provider.
    if (wantedProvider === null || wantedProvider.toLowerCase() === diskProvider.toLowerCase()) {
      if (diskProvider.toLowerCase().startsWith('kettu_')) {
        const alreadySent =
          attach.providerLaunch?.codexThreadConfig?.modelProvider?.toLowerCase() ===
          diskProvider.toLowerCase()
        if (alreadySent) return null
        const prepared = await this.host.providerPins
          .prepareCodexProviderLaunchByKey(record, diskProvider, attach.projectTrusted)
          .catch(() => null)
        if (!prepared) return null
        const retryAttach: SessionOptions = {
          ...attach,
          providerLaunch: prepared.launch,
          codexModelProvider: undefined,
          officialProviderIsolation: undefined,
        }
        try {
          const setup = await resumeOrLoad(retryAttach)
          record.provider = {
            providerId: prepared.providerId,
            model: prepared.model,
            protocol: prepared.protocol,
          }
          if (prepared.model) record.model = prepared.model
          this.host.update(live, { provider: { ...record.provider } })
          if (this.host.records.has(record.id)) this.host.saveIndex(record.id)
          return {
            setup,
            attach: retryAttach,
            providerLaunch: prepared.launch,
            renewed: false,
          }
        } catch (retryError) {
          prepared.launch.bridgeLease?.release()
          throw retryError
        }
      }
      if (parsed.kind === 'mismatch' && attach.codexModelProvider !== diskProvider) {
        const retryAttach: SessionOptions = {
          ...attach,
          providerLaunch: undefined,
          codexModelProvider: diskProvider,
          officialProviderIsolation: undefined,
        }
        const setup = await resumeOrLoad(retryAttach)
        return { setup, attach: retryAttach, providerLaunch: undefined, renewed: false }
      }
      return null
    }

    if (record.folderMoved) return null
    // Session explicitly targets a different model_provider than the persisted thread.
    // Codex 0.174+ forbids changing model_provider on thread/resume, so start a fresh thread
    // under the target provider and carry Kettu's stored conversation into the next turn.
    const freshBase = await this.host.frozenPrefixes.freshAttachForRenew(live, runtime, attach)
    const freshAttach: SessionOptions =
      !freshBase.providerLaunch && wantedProvider === 'openai'
        ? { ...freshBase, codexModelProvider: 'openai' }
        : freshBase
    try {
      const renewedSetup = await this.renew(live, connection, freshAttach, runtime, resolvedCwd)
      const hasHistory =
        live.partial || live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
      if (hasHistory) {
        record.carry = record.carry
          ? { ...record.carry, fromTurn: 1 }
          : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
        this.host.save(live)
      }
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id} (${record.agentId}): Codex thread provider (${diskProvider}) differs from target (${wantedProvider}); renewed with carried context`,
      )
      return {
        setup: renewedSetup,
        attach: freshAttach,
        providerLaunch: freshAttach.providerLaunch,
        renewed: true,
      }
    } catch (renewError) {
      freshAttach.providerLaunch?.bridgeLease?.release()
      throw renewError
    }
  }

  /**
   * Recovers an OMP session during live attach when `omp acp` rejects the saved session because
   * its custom model was deleted: opens a fresh OMP session on an active/selected model, drops
   * stale deleted-model references, and marks cached history to be carried into the next turn.
   */
  async recoverOmpAttachModelRestore(params: {
    live: Live
    runtime: AgentRuntime
    connection: AgentConnection
    attach: SessionOptions
    own: readonly ConfigOption[]
    missingModel: string
    resolvedCwd?: string
    error?: unknown
    recoverMissingHistory?: boolean
  }): Promise<{
    setup: Awaited<ReturnType<SessionRenewal['renew']>>
    providerLaunch?: SessionProviderLaunchSpec
    modelFallback: NonNullable<SessionSetup['modelFallback']>
    own: ConfigOption[]
  }> {
    const { live, runtime, connection, attach, own, missingModel, resolvedCwd, error } = params
    const { record } = live
    const unanswered = this.host.hasNeverAnswered(live)
    if (!unanswered && params.recoverMissingHistory === false && error !== undefined) {
      throw error
    }
    const freshBase = await this.host.frozenPrefixes.freshAttachForRenew(live, runtime, attach)
    const freshAttach: SessionOptions = { ...freshBase }
    delete freshAttach.fallbackModel
    delete freshAttach.allowDetachedModelFallback
    let renewedSetup: Awaited<ReturnType<SessionRenewal['renew']>>
    try {
      renewedSetup = await this.renew(live, connection, freshAttach, runtime, resolvedCwd)
    } catch (renewErr) {
      freshAttach.providerLaunch?.bridgeLease?.release()
      throw renewErr
    }
    const cleanedOwn = own.filter(
      (option) => !(option.category === 'model' && option.value === missingModel),
    )
    const activeModelOption = renewedSetup.config.find((option) => option.category === 'model')
    const chosenModel = modelOf(cleanedOwn)
    const fallbackModel =
      (chosenModel &&
      chosenModel !== missingModel &&
      activeModelOption &&
      isValueOf(activeModelOption, chosenModel)
        ? chosenModel
        : null) ??
      modelOf(renewedSetup.config) ??
      null
    this.host.ompFallback.replaceMissingOmpModelInRecord(record, missingModel, fallbackModel)
    live.emptyReplay = false
    if (!unanswered) {
      record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
    }
    this.host.save(live)
    this.host.deps.diagnostics.log(
      'warn',
      `Session ${live.id} (${record.agentId}): could not restore deleted model ${missingModel} on attach; renewed${unanswered ? '' : ' with carried context'} on ${fallbackModel ?? 'default model'}`,
    )
    return {
      setup: renewedSetup,
      providerLaunch: freshAttach.providerLaunch,
      modelFallback: { missingModel, fallbackModel },
      own: cleanedOwn,
    }
  }

  async renew(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
    runtime?: AgentRuntime | null,
    cwd?: string,
  ): Promise<{
    config: ConfigOption[]
    modelLevels?: Record<string, ConfigOption | null>
    modelSpeeds?: Record<string, ConfigOption | null>
    modelProvider?: string
  }> {
    const setup = await connection.newSession(cwd ?? (await this.host.cwdOf(live)), attach)
    if (attach.signal?.aborted) {
      if (runtime) await this.host.removeUnlisted(live.id, runtime, setup.sessionId).catch(() => {})
      throw attach.signal.reason ?? new Error('Aborted')
    }
    if (
      this.host.frozenPrefixes.clearPromptPrefix(live.record) &&
      this.host.records.get(live.id) === live.record
    ) {
      this.host.saveIndex(live.id)
    }
    live.record.acpSessionId = setup.sessionId
    this.host.sides.renewed(live.record)
    delete live.record.folderMoved
    live.startOver = false
    delete live.record.outsideTail
    delete live.record.codexStuckCompactionModel
    live.codexLastCompletedModel = null
    live.scope = newTurnScope()
    this.host.frozenPrefixes.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.stampConfig(live.record)
    await this.host.providerPins.pinCodexProviderFromSetup(live, setup)
    // Every write stores the head, so the next one takes it; the entries stay as stored.
    live.sessionDirty = true
    this.host.update(live, {
      acpSessionId: setup.sessionId,
      provider: live.record.provider ? { ...live.record.provider } : null,
    })
    this.host.save(live)
    this.host.upstreamTitles.syncInitialUpstreamTitle(live, { includeAgent: true })
    return {
      config: setup.config,
      ...(setup.modelProvider ? { modelProvider: setup.modelProvider } : {}),
      ...(setup.modelLevels ? { modelLevels: setup.modelLevels } : {}),
      ...(setup.modelSpeeds ? { modelSpeeds: setup.modelSpeeds } : {}),
    }
  }
}
