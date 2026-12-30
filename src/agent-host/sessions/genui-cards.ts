import type {
  GenUiAnswer,
  GenUiCreateRequest,
  GenUiCreateResult,
  GenUiUpdateRequest,
  GenUiUpdateResult,
} from '../genui/tools'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import {
  buildGenUiFallbackMarkdown,
  formatGenUiActionNotice,
  GENUI_FORMAT,
  type GenUiState,
  type GenUiSubmission,
} from '@shared/genui'
import type {
  FromChannel,
  FromDevice,
  FromSession,
  Patch,
  QueuedComments,
  SessionView,
  GenUiEntry,
  UserContent,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface GenUiCardsHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly genuiWaits: SessionEntryMap<(answer: GenUiAnswer) => void>
  readonly now: () => number
  recordOf(sessionId: string): SessionRecord
  touch(sessionId: string): void
  updateBadge(): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  nextId(live: Live, prefix?: string): string
  persist(live: Live): void
  revive(sessionId: string): Promise<Live>
  titleOf(live: Live): string
  queue(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: {
      kettu?: true
      from?: FromSession
      language?: string
      channel?: FromChannel
      requestId?: string
    },
  ): Promise<{ itemId: string | null }>
  stopWaiting(live: Live): void
}

/** Interactive cards an agent draws in the thread, and the answers the user gives in them. */
export class GenUiCards {
  constructor(private readonly host: GenUiCardsHost) {}

  /** Creates an inline GenUI card in the session thread; arms a wait when `blocking`. */
  genuiCreated(
    sessionId: string,
    req: GenUiCreateRequest,
    waitMs: number,
  ): GenUiCreateResult | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: GenUiEntry = {
      kind: 'genui',
      id: this.host.nextId(live),
      format: GENUI_FORMAT,
      mode: req.mode,
      title: req.title,
      interaction: req.interaction,
      status: req.interaction === 'blocking' ? 'waiting' : 'active',
      ...(req.spec ? { spec: req.spec } : {}),
      ...(req.html ? { html: req.html } : {}),
      ...(req.height !== undefined ? { height: req.height } : {}),
      state: { ...req.state },
      initialState: { ...req.state },
      fallbackMarkdown: req.fallbackMarkdown,
      after: agentEntryBefore(live.thread),
      at: this.host.now(),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    if (req.interaction === 'blocking') {
      const answer = this.armGenUiWait(live, entry.id, entry.title, waitMs)
      return { entryId: entry.id, status: 'waiting', answer }
    }
    this.host.touch(live.id)
    return { entryId: entry.id, status: 'active' }
  }

  /** Updates an existing inline GenUI card in place (spec, state patch, title, or status). */
  genuiUpdated(
    sessionId: string,
    entryId: string,
    req: GenUiUpdateRequest,
    waitMs: number,
  ): GenUiUpdateResult | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') return null
    if (entry.status === 'submitted') {
      return { entryId, status: 'submitted', state: entry.state }
    }
    const nextMode = req.mode ?? (req.html && !req.spec ? 'html' : entry.mode)
    const nextTitle = req.title ?? entry.title
    const nextSpec = req.spec ?? entry.spec
    const nextHtml = req.html ?? entry.html
    const nextHeight = req.height ?? entry.height
    const nextState: GenUiState = req.patchState
      ? { ...entry.state, ...req.patchState }
      : entry.state
    const nextInteraction = req.interaction ?? entry.interaction
    const nextStatus =
      req.status ??
      (nextInteraction === 'blocking' && entry.status === 'active'
        ? 'waiting'
        : nextInteraction === 'passive' && entry.status === 'waiting'
          ? 'active'
          : entry.status)
    const fallbackMarkdown =
      req.fallbackMarkdown ??
      buildGenUiFallbackMarkdown(nextTitle, nextSpec, nextState, entry.submission)

    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          mode: nextMode,
          title: nextTitle,
          interaction: nextInteraction,
          status: nextStatus,
          ...(nextSpec ? { spec: nextSpec } : {}),
          ...(nextHtml ? { html: nextHtml } : {}),
          ...(nextHeight !== undefined ? { height: nextHeight } : {}),
          state: nextState,
          fallbackMarkdown,
        },
      },
    ])

    let answer: Promise<GenUiAnswer> | undefined
    if (nextStatus === 'waiting' && !this.host.genuiWaits.has(sessionId, entryId)) {
      answer = this.armGenUiWait(live, entryId, nextTitle, waitMs)
    } else if (nextStatus !== 'waiting' && this.host.genuiWaits.has(sessionId, entryId)) {
      const resolve = this.host.genuiWaits.take(sessionId, entryId)
      live.origins.delete(`genui:${entryId}`)
      this.host.stopWaiting(live)
      this.host.updateBadge()
      resolve?.({ kind: 'dismissed' })
    }
    this.host.touch(live.id)
    return {
      entryId,
      status: nextStatus,
      state: nextState,
      ...(answer ? { answer } : {}),
    }
  }

  /** Persists local interactive state changes on an inline GenUI card without waking the agent. */
  async saveGenUiState(sessionId: string, entryId: string, state: GenUiState): Promise<void> {
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))
    if (entry.status !== 'active' && entry.status !== 'waiting') return
    const fallbackMarkdown = buildGenUiFallbackMarkdown(
      entry.title,
      entry.spec,
      state,
      entry.submission,
    )
    this.host.emit(live, [
      { op: 'entry.update', id: entryId, changes: { state, fallbackMarkdown } },
    ])
    this.host.persist(live)
  }

  /** Handles a GenUI card submission: resolves blocking waits or starts a passive follow-up turn. */
  async submitGenUi(
    params: {
      sessionId: string
      entryId: string
      action: string
      label?: string
      summary?: string
      state: GenUiState
      payload?: GenUiState
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    this.host.recordOf(params.sessionId)
    const live = await this.host.revive(params.sessionId)
    const entry = live.thread.byId[params.entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))

    const summary = params.summary?.trim() || params.label?.trim() || undefined
    const submission: GenUiSubmission = {
      action: params.action,
      state: params.state,
      ...(params.payload !== undefined ? { payload: params.payload } : {}),
      ...(summary !== undefined ? { summary } : {}),
      submittedAt: this.host.now(),
    }

    if (entry.status === 'waiting') {
      if (!this.host.genuiWaits.has(params.sessionId, params.entryId)) {
        throw new HostError('not_found', t('session.waiting.genui.answered'), {
          reason: ALREADY_ANSWERED,
          device: entry.device ?? null,
        })
      }
      this.settleGenUi(params.sessionId, params.entryId, { kind: 'submitted', submission }, device)
      return
    }

    if (entry.interaction === 'blocking' || entry.status !== 'active') {
      throw new HostError('not_found', t('session.waiting.genui.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }

    const fallbackMarkdown = buildGenUiFallbackMarkdown(
      entry.title,
      entry.spec,
      params.state,
      submission,
    )
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: params.entryId,
        changes: {
          state: params.state,
          status: 'submitted',
          submission,
          fallbackMarkdown,
          ...(device ? { device } : {}),
        },
      },
    ])
    this.host.persist(live)
    this.host.touch(live.id)

    const notice = formatGenUiActionNotice({
      entryId: entry.id,
      title: entry.title,
      action: params.action,
      summary: summary ?? params.action,
      state: params.state,
      ...(params.payload !== undefined ? { payload: params.payload } : {}),
    })
    try {
      await this.host.queue(params.sessionId, [{ type: 'text', text: notice }], portId, device)
    } catch (error) {
      const target = this.host.live.get(live.id)
      if (!target) throw error
      const card = target.thread.byId[entry.id]
      if (
        card?.kind === 'genui' &&
        card.status === 'submitted' &&
        card.submission?.submittedAt === submission.submittedAt
      ) {
        const draft = {
          ...entry,
          state: params.state,
          fallbackMarkdown: buildGenUiFallbackMarkdown(entry.title, entry.spec, params.state),
          ...(card.artifactId !== undefined ? { artifactId: card.artifactId } : {}),
        }
        // Replace by ID so JSON clients also drop the failed submission and device.
        this.host.emit(target, [{ op: 'entry.add', entry: draft }])
        this.host.persist(target)
      }
      throw error
    }
  }

  /** Dismisses a waiting or active GenUI card without submitting. */
  async dismissGenUi(sessionId: string, entryId: string, device?: FromDevice): Promise<void> {
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))
    if (entry.status === 'waiting') {
      this.settleGenUi(sessionId, entryId, { kind: 'dismissed' }, device)
      return
    }
    if (entry.status === 'active') {
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: entryId,
          changes: { status: 'dismissed', ...(device ? { device } : {}) },
        },
      ])
      this.host.persist(live)
      this.host.touch(live.id)
    }
  }

  /** Reads a GenUI card and its session's project path for Artifact promotion, persisting optional latest state first. */
  async genuiForPromote(
    sessionId: string,
    entryId: string,
    state?: GenUiState,
  ): Promise<{ projectPath: string; entry: GenUiEntry }> {
    const record = this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))
    if (state !== undefined && (entry.status === 'active' || entry.status === 'waiting')) {
      const fallbackMarkdown = buildGenUiFallbackMarkdown(
        entry.title,
        entry.spec,
        state,
        entry.submission,
      )
      this.host.emit(live, [
        { op: 'entry.update', id: entryId, changes: { state, fallbackMarkdown } },
      ])
      this.host.persist(live)
      const updated = live.thread.byId[entryId]
      if (updated?.kind === 'genui') {
        return { projectPath: record.projectPath, entry: updated }
      }
    }
    return { projectPath: record.projectPath, entry }
  }

  /** Records the Artifact id on a GenUI card after promoting it into the project's Artifacts. */
  async genuiPromoted(sessionId: string, entryId: string, artifactId: string): Promise<void> {
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { artifactId } }])
    this.host.persist(live)
    this.host.touch(live.id)
  }

  private armGenUiWait(
    live: Live,
    entryId: string,
    title: string,
    waitMs: number,
  ): Promise<GenUiAnswer> {
    live.origins.set(`genui:${entryId}`, entryId)
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.genui', { title }),
      { id: entryId },
    )
    return new Promise<GenUiAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleGenUi(live.id, entryId, { kind: 'expired' }),
        waitMs,
      )
      this.host.genuiWaits.set(live.id, entryId, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
  }

  settleGenUi(sessionId: string, entryId: string, answer: GenUiAnswer, device?: FromDevice): void {
    const resolve = this.host.genuiWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`genui:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'genui' && entry.status === 'waiting') {
        if (answer.kind === 'submitted') {
          const fallbackMarkdown = buildGenUiFallbackMarkdown(
            entry.title,
            entry.spec,
            answer.submission.state,
            answer.submission,
          )
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: {
                state: answer.submission.state,
                status: 'submitted',
                submission: answer.submission,
                fallbackMarkdown,
                ...(device ? { device } : {}),
              },
            },
          ])
        } else {
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { status: 'dismissed', ...(device ? { device } : {}) },
            },
          ])
        }
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }
}
