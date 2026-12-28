import type { BotToolReceipt, BotToolRef } from '@shared/bot-tools'
import type { DeviceAccessAnswer, DeviceAccessDecision } from '@shared/device-agent'
import type { PublishListingText, PublishVisibility } from '@shared/market-publish'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { originLabel, type BrowserOriginAnswer } from '@shared/browser'
import type { ControlSurface, SurfaceAccessAnswer, SurfaceAccessDecision } from '@shared/control'
import type {
  ComputerApp,
  ComputerAppAnswer,
  ComputerAppDecision,
  ComputerSetupStep,
} from '@shared/computer-use'
import {
  threadEntries,
  type FromDevice,
  type Patch,
  type SessionView,
  type BrowserOriginEntry,
  type DeviceAccessEntry,
  type SurfaceAccessBrowserUpload,
  type SurfaceAccessEntry,
  type MarketPublishEntry,
  type MarketPublishOutcome,
  type SettingChangeItem,
  type SettingsChangeEntry,
  type TaskDeliveryEntry,
  type SettingsChangeOutcome,
  type RoutineChangeEntry,
  type RoutineChangeOutcome,
  type McpChangeEntry,
  type McpChangeOutcome,
  type ExtensionChangeEntry,
  type ExtensionChangeOutcome,
  type ExtensionInstallPreview,
  type ComputerAppEntry,
  type ComputerSetupEntry,
  type ApprovedWorkflowNotice,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { MarketAnswer, MarketAsk } from '../marketplace/publish-tools'
import type { SettingsAnswer, SettingsAsk } from '../settings/tools'
import type { RoutineAnswer, RoutineAsk } from '../routines/tools'
import type { McpAnswer, McpAsk } from '../marketplace/mcp-tools'
import type { ExtensionAnswer, ExtensionAsk } from '../marketplace/extension-tools'
import { HostError, invalidParams, notFound } from '../errors'
import { listOf, t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live, OriginRequest, AppRequest, TurnSender } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionManagerDeps } from './deps'
import { ANSWERS_KEPT, ROUTINE_ATTENTION } from './constants'
import { originKey } from './session-values'

/** What it needs of the session manager. */
export interface RequestCardsHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly originRequests: Map<string, OriginRequest>
  readonly deviceWaits: SessionEntryMap<(answer: DeviceAccessAnswer) => void>
  readonly surfaceWaits: SessionEntryMap<(answer: SurfaceAccessAnswer) => void>
  readonly marketWaits: SessionEntryMap<(answer: MarketAnswer) => void>
  readonly marketAnswering: SessionEntryMap<true>
  readonly settingsWaits: SessionEntryMap<(answer: SettingsAnswer) => void>
  readonly routineWaits: SessionEntryMap<(answer: RoutineAnswer) => void>
  readonly mcpWaits: SessionEntryMap<(answer: McpAnswer) => void>
  readonly extensionWaits: SessionEntryMap<(answer: ExtensionAnswer) => void>
  readonly appRequests: Map<number, AppRequest>
  readonly setupRequests: Map<
    number,
    {
      sessionId: string
      entryId: string
      declinedBy: FromDevice | null
      mirrored?: { sessionId: string; entryId: string }
    }
  >
  readonly now: () => number
  recordOf(sessionId: string): SessionRecord
  touch(sessionId: string): void
  updateBadge(): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  waitingCountOf(live: Live, now?: number): number
  controlNote(
    sessionId: string,
    surface: ControlSurface,
    note:
      | { event: 'handed_back'; durationMs: number }
      | { event: 'paused'; app: string }
      | { event: 'used'; name: string },
  ): void
  update(live: Live, changes: Partial<SessionView>): void
  nextId(live: Live, prefix?: string): string
  persist(live: Live): void
  inFrontForUnread(sessionId: string, sender?: TurnSender | null): boolean
  revive(sessionId: string): Promise<Live>
  titleOf(live: Live): string
  stopWaiting(live: Live): void
}

/** A line that put an item on a Bot's list; null for any other line. */
export type BotToolLine = { bot: BotToolReceipt; tool: BotToolRef } | null

/** Cards that ask the user before an agent uses a site, a device or an app, or changes Kettu. */
export class RequestCards {
  constructor(private readonly host: RequestCardsHost) {}

  /**
   * An agent's page wants to open a new origin, which waits for the user in the session's thread
   * and marks the session as waiting, as a permission request does.
   */
  browserOriginAsked(sessionId: string, requestId: number, origin: string, owner = ''): void {
    const live = this.host.live.get(sessionId)
    const key = originKey(owner, requestId)
    if (!live || this.host.originRequests.has(key)) return
    const entry: BrowserOriginEntry = {
      kind: 'browser_origin',
      id: this.host.nextId(live),
      requestId,
      origin,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(key, entry.id)
    this.host.originRequests.set(key, {
      sessionId,
      entryId: entry.id,
      owner,
      requestId,
      answer: null,
    })
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.browserOrigin', { site: originLabel(origin) }),
      { id: entry.id },
    )
  }

  /**
   * The wait ended, so the thread's card takes the answer and the session waits no longer. It is
   * labelled with the device whose answer it is: the one that answered the card first, or the
   * desktop app whose own pane answered, `ownerDevice`.
   */
  browserOriginSettled(
    requestId: number,
    decision: BrowserOriginAnswer,
    owner = '',
    ownerDevice?: FromDevice,
  ): void {
    const key = originKey(owner, requestId)
    const waiting = this.host.originRequests.get(key)
    if (!waiting) return
    this.host.originRequests.delete(key)
    const live = this.host.live.get(waiting.sessionId)
    if (!live) return
    live.origins.delete(key)
    const device =
      decision === 'timeout'
        ? null
        : waiting.answer?.decision === decision
          ? waiting.answer.device
          : (ownerDevice ?? null)
    if (decision !== 'timeout') {
      live.originsAnswered.set(waiting.entryId, device)
      if (live.originsAnswered.size > ANSWERS_KEPT) {
        live.originsAnswered.delete(live.originsAnswered.keys().next().value!)
      }
    }
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'browser_origin') {
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: { decision, ...(device ? { device } : {}) },
        },
      ])
    }
    this.host.stopWaiting(live)
    this.host.touch(live.id)
    this.host.updateBadge()
  }

  /**
   * An agent wants a mobile device for the first time in this session: a card in the thread that
   * waits for the user, as a new site does, and settles with their answer or `timeout`.
   */
  deviceAccessAsked(
    sessionId: string,
    deviceId: string,
    deviceName: string,
    waitMs: number,
  ): Promise<DeviceAccessAnswer> {
    const live = this.host.live.get(sessionId)
    if (!live) return Promise.resolve('timeout')
    const entry: DeviceAccessEntry = {
      kind: 'device_access',
      id: this.host.nextId(live),
      deviceId,
      deviceName,
      decision: null,
      expiresAt: Date.now() + waitMs,
      after: agentEntryBefore(live.thread),
    }
    const key = `device:${entry.id}`
    live.origins.set(key, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.deviceAccess', { device: deviceName }),
      { id: entry.id },
    )
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleDeviceAccess(sessionId, entry.id, 'timeout'),
        waitMs,
      )
      this.host.deviceWaits.set(sessionId, entry.id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  /**
   * An agent wants a terminal the user opened in its session: a card in the thread that waits for
   * the user, as a device's first use does, and settles with their answer or `timeout`.
   */
  surfaceAccessAsked(
    sessionId: string,
    target: { surface: 'terminal' | 'browser'; id: string; name: string },
    ask: {
      readOnly: boolean
      rename?: string
      passwords?: boolean
      browserTarget?: boolean
      browserUpload?: SurfaceAccessBrowserUpload
    },
    waitMs: number,
  ): Promise<SurfaceAccessAnswer> {
    const live = this.host.live.get(sessionId)
    if (!live) return Promise.resolve('timeout')
    const entry: SurfaceAccessEntry = {
      kind: 'surface_access',
      id: this.host.nextId(live),
      surface: target.surface,
      targetId: target.id,
      targetName: target.name,
      ...(ask.readOnly ? { readOnly: true as const } : {}),
      ...(ask.passwords ? { passwords: true as const } : {}),
      ...(ask.rename !== undefined ? { rename: ask.rename } : {}),
      ...(ask.browserTarget ? { browserTarget: true as const } : {}),
      ...(ask.browserUpload ? { browserUpload: ask.browserUpload } : {}),
      decision: null,
      expiresAt: Date.now() + waitMs,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`surface:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      target.surface === 'browser'
        ? ask.browserUpload
          ? t('attention.browserUploadAccess', {
              site: target.name,
              count: ask.browserUpload.files.length,
            })
          : ask.browserTarget
            ? t('attention.browserTargetAccess', { target: target.name })
            : t('attention.tabAccess', { tab: target.name })
        : ask.rename !== undefined
          ? t('attention.terminalRename', { terminal: target.name, name: ask.rename })
          : t('attention.terminalAccess', { terminal: target.name }),
      { id: entry.id },
    )
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleSurfaceAccess(sessionId, entry.id, 'timeout'),
        waitMs,
      )
      this.host.surfaceWaits.set(sessionId, entry.id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  /** A window's or a device's answer to a terminal card; the first one counts. */
  answerSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessDecision,
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'surface_access')
      throw notFound(t('session.waiting.terminal.gone'))
    if (entry.decision !== null || !this.host.surfaceWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.terminal.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSurfaceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the cards that allowed the agent a terminal as taken back. */
  surfaceAccessRevoked(sessionId: string, targetId: string): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    if (!live) return
    const patches = threadEntries(live.thread)
      .filter(
        (entry) =>
          entry.kind === 'surface_access' &&
          entry.targetId === targetId &&
          entry.decision === 'allow' &&
          !entry.revoked,
      )
      .map((entry) => ({
        op: 'entry.update' as const,
        id: entry.id,
        changes: { revoked: true as const },
      }))
    if (patches.length > 0) this.host.emit(live, patches)
  }

  /** Full access let the agent use a terminal the user opened without asking: the thread says so. */
  surfaceUsed(sessionId: string, surface: ControlSurface, name: string): void {
    this.host.controlNote(sessionId, surface, { event: 'used', name })
  }

  settleSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.host.surfaceWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`surface:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'surface_access' && entry.decision === null) {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision, ...(device ? { device } : {}) } },
        ])
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(decision)
  }

  /** A window's or a device's answer to a device card; the first one counts. */
  answerDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessDecision,
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'device_access') throw notFound(t('session.waiting.device.gone'))
    if (entry.decision !== null || !this.host.deviceWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.device.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleDeviceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the session's allow for a device as taken back on the cards that gave it. */
  deviceAccessRevoked(sessionId: string, deviceId: string): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    if (!live) return
    const patches = threadEntries(live.thread)
      .filter(
        (entry) =>
          entry.kind === 'device_access' &&
          entry.deviceId === deviceId &&
          entry.decision === 'session' &&
          !entry.revoked,
      )
      .map((entry) => ({
        op: 'entry.update' as const,
        id: entry.id,
        changes: { revoked: true as const },
      }))
    if (patches.length > 0) this.host.emit(live, patches)
  }

  settleDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.host.deviceWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`device:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'device_access' && entry.decision === null) {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision, ...(device ? { device } : {}) } },
        ])
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(decision)
  }

  /**
   * An agent wants to publish to the Kettu Marketplace, or to unlist a listing: a card in the
   * thread that waits for the user as a device's first use does, and settles with their answer,
   * `expired` after `waitMs`, or `ended` when the session closes. The turn's end leaves it waiting.
   */
  marketAsked(
    sessionId: string,
    ask: MarketAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<MarketAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: MarketPublishEntry = {
      kind: 'market_publish',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`market:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t(ask.action === 'unlist' ? 'attention.marketUnlist' : 'attention.marketPublish', {
        name: ask.item.name,
      }),
      { id: entry.id },
    )
    const answer = new Promise<MarketAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleMarket(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.marketWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /**
   * A Marketplace action an agent did without asking, because its session had full access: a
   * record in the thread, already under way, that `marketSettled` completes. It waits for nobody,
   * so it neither marks the session as waiting nor raises attention.
   */
  marketRecorded(sessionId: string, ask: MarketAsk): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: MarketPublishEntry = {
      kind: 'market_publish',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: Date.now(),
      auto: true,
      outcome: {
        kind:
          ask.action === 'unlist'
            ? 'unlisting'
            : ask.action === 'delete'
              ? 'deleting'
              : 'publishing',
      },
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
    return entry.id
  }

  /**
   * A window's or a device's answer to a Marketplace card; the first one counts. Publish on a first
   * publish sets the publisher name before anything else, and a name the service refuses keeps the
   * card waiting with the reason.
   */
  async answerMarket(
    sessionId: string,
    entryId: string,
    given: {
      decision: 'confirm' | 'later'
      visibility?: PublishVisibility
      notes?: string
      fixes?: string[]
      handle?: string
      listing?: PublishListingText
    },
    setPublisher: (handle: string) => Promise<void>,
    device?: FromDevice,
  ): Promise<void> {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'market_publish') throw notFound(t('session.waiting.market.gone'))
    const answered = (): HostError =>
      new HostError('not_found', t('session.waiting.market.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    if (
      entry.outcome !== null ||
      !this.host.marketWaits.has(sessionId, entryId) ||
      this.host.marketAnswering.has(sessionId, entryId)
    )
      throw answered()
    if (given.decision === 'confirm' && entry.action === 'publish' && entry.publisher) {
      if (!given.handle) throw invalidParams(t('session.publisherName'))
      this.host.marketAnswering.set(sessionId, entryId, true)
      try {
        await setPublisher(given.handle)
      } finally {
        this.host.marketAnswering.delete(sessionId, entryId)
      }
      if (!this.host.marketWaits.has(sessionId, entryId)) throw answered()
    }
    const notes = given.notes === undefined ? entry.notes : given.notes.trim() || null
    this.settleMarket(
      sessionId,
      entryId,
      given.decision === 'later'
        ? { decision: 'later' }
        : {
            decision: 'confirm',
            visibility: given.visibility ?? null,
            notes,
            ...(given.fixes ? { fixes: given.fixes } : {}),
            ...(given.listing ? { listing: given.listing } : {}),
          },
      device,
    )
  }

  /** What became of a card the user answered: published, unlisted or refused. */
  marketSettled(sessionId: string, entryId: string, outcome: MarketPublishOutcome): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'market_publish') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  settleMarket(
    sessionId: string,
    entryId: string,
    answer: MarketAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.host.marketWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`market:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'market_publish' && entry.outcome === null) {
        const outcome: MarketPublishOutcome =
          answer.decision === 'confirm'
            ? {
                kind:
                  entry.action === 'unlist'
                    ? 'unlisting'
                    : entry.action === 'delete'
                      ? 'deleting'
                      : 'publishing',
              }
            : { kind: answer.decision }
        const changes = {
          outcome,
          ...(answer.decision === 'confirm' ? { notes: answer.notes } : {}),
          ...(answer.decision === 'confirm' && answer.visibility
            ? { visibility: answer.visibility }
            : {}),
          ...(device ? { device } : {}),
        }
        this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }])
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to change Kettu's settings: a card in the thread that waits for the user as a
   * permission request does, and settles with their answer, `expired` after `waitMs`, or `ended`
   * with the turn.
   */
  settingsAsked(
    sessionId: string,
    ask: SettingsAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<SettingsAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: SettingsChangeEntry = {
      kind: 'settings_change',
      id: this.host.nextId(live),
      items: ask.items,
      asked: true,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`settings:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.settingsChange', { count: ask.items.length }),
      { id: entry.id },
    )
    const answer = new Promise<SettingsAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSettings(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.settingsWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A non-sensitive setting change made without asking: only the line it leaves, with its undo. */
  settingsRecorded(sessionId: string, items: SettingChangeItem[]): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: SettingsChangeEntry = {
      kind: 'settings_change',
      id: this.host.nextId(live),
      items,
      asked: false,
      expiresAt: null,
      outcome: { kind: 'changed' },
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /**
   * A task this session's suggestion card started ended: what it delivered goes at the end of
   * the conversation, which is read back from storage if it is not open, without its agent.
   */
  async taskDelivered(
    sessionId: string,
    delivery: Omit<TaskDeliveryEntry, 'kind' | 'id' | 'after'>,
  ): Promise<void> {
    if (!this.host.records.has(sessionId)) return
    const live = await this.host.revive(sessionId)
    const entry: TaskDeliveryEntry = {
      kind: 'task_delivery',
      id: this.host.nextId(live),
      ...delivery,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    if (!this.host.inFrontForUnread(live.id, live.sender)) live.unread = true
    this.host.touch(live.id)
    this.host.updateBadge()
  }

  /** The delivery of a task in the conversation it started from, for Save and Publish. */
  async taskDelivery(sessionId: string, taskId: string): Promise<TaskDeliveryEntry | null> {
    if (!this.host.records.has(sessionId)) return null
    const live = await this.host.revive(sessionId)
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (entry?.kind === 'task_delivery' && entry.taskId === taskId) return entry
    }
    return null
  }

  /** The user asked the session's agent to publish the workflow a task delivered. */
  taskPublishAsked(sessionId: string, entryId: string): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'task_delivery') return
    this.host.emit(live, [
      { op: 'entry.update', id: entryId, changes: { publishAsked: this.host.now() } },
    ])
  }

  /** A window's or a device's answer to a settings card; the first one counts. */
  answerSettings(
    sessionId: string,
    entryId: string,
    decision: 'change' | 'keep',
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'settings_change')
      throw notFound(t('session.waiting.settings.gone'))
    if (entry.outcome !== null || !this.host.settingsWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.settings.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSettings(sessionId, entryId, { decision }, device)
  }

  /** What became of a change the user confirmed, or of one undone later. */
  settingsSettled(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'settings_change') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  /**
   * An agent wants to add an MCP server to the library or turn library servers on or off: a card
   * in the thread that waits for the user as a permission request does, in every mode, and settles
   * with their answer, `expired` after `waitMs`, or `ended` with the turn.
   */
  mcpAsked(
    sessionId: string,
    ask: McpAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<McpAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: McpChangeEntry = {
      kind: 'mcp_change',
      id: this.host.nextId(live),
      ...ask,
      restore: null,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`mcp:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    const titles = [...new Set(ask.items.map((item) => item.title))]
    const body = ask.server
      ? t('attention.mcpAdd', { name: ask.server.title })
      : t(ask.items.every((item) => item.to) ? 'attention.mcpOn' : 'attention.mcpOff', {
          name: listOf(titles),
        })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.host.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
        id: entry.id,
      })
    }
    const answer = new Promise<McpAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleMcp(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.mcpWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** An MCP library switch made without asking: only the line it leaves, with its undo. */
  mcpRecorded(
    sessionId: string,
    ask: McpAsk,
    restore: NonNullable<McpChangeEntry['restore']>,
  ): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: McpChangeEntry = {
      kind: 'mcp_change',
      id: this.host.nextId(live),
      ...ask,
      restore: restore.length > 0 ? restore : null,
      expiresAt: 0,
      outcome: { kind: 'done' },
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /** A window's or a device's answer to an MCP library card; the first one counts. */
  answerMcp(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'mcp_change') throw notFound(t('session.waiting.mcpChange.gone'))
    if (entry.outcome !== null || !this.host.mcpWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.mcpChange.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleMcp(sessionId, entryId, { decision }, device)
  }

  /** What became of an MCP library card the user approved, with what its switches did. */
  mcpSettled(
    sessionId: string,
    entryId: string,
    outcome: McpChangeOutcome,
    restore?: McpChangeEntry['restore'],
  ): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'mcp_change') return
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: { outcome, ...(restore !== undefined ? { restore } : {}) },
      },
    ])
  }

  /**
   * What a line put on a Bot's list, while Undo still takes it off. Every Undo of a library line
   * asks this first, through a manager that brings back a session it had let go of.
   */
  botToolOn(sessionId: string, entryId: string): BotToolLine {
    const entry = this.host.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'mcp_change' && entry?.kind !== 'extension_change') return null
    const { bot, outcome } = entry
    if (!bot || outcome?.kind !== 'done' || outcome.undone || outcome.stale) return null
    const tool: BotToolRef = {
      kind: entry.kind === 'mcp_change' ? 'mcp' : 'skill',
      id: (entry.kind === 'mcp_change' ? entry.server?.serverId : entry.install?.installedId) ?? '',
    }
    return tool.id ? { bot, tool } : null
  }

  /** A switch line's change, for its undo: what it did, once it was made and not undone. */
  mcpChange(sessionId: string, entryId: string): NonNullable<McpChangeEntry['restore']> {
    this.host.recordOf(sessionId)
    const entry = this.host.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'mcp_change') throw notFound(t('session.waiting.mcpChange.noChange'))
    if (
      entry.action !== 'switch' ||
      entry.restore === null ||
      entry.outcome?.kind !== 'done' ||
      entry.outcome.undone ||
      entry.outcome.stale
    ) {
      throw new HostError('conflict', t('session.waiting.mcpChange.noUndo'))
    }
    return entry.restore
  }

  settleMcp(sessionId: string, entryId: string, answer: McpAnswer, device?: FromDevice): void {
    const resolve = this.host.mcpWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`mcp:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'mcp_change' && entry.outcome === null) {
        // Confirm is settled by what doing it gives; the card holds until then.
        if (answer.decision !== 'confirm') {
          const outcome: McpChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.host.stopWaiting(live)
      if (live.record.origin === 'routine' && this.host.waitingCountOf(live) === 0) {
        this.host.deps.routine?.current?.waiting(live.id, false)
      }
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to install or switch a Marketplace extension (plugin, skill, or theme): adds a
   * confirmation card to the thread that waits for the user and settles on answer, expiry, or turn end.
   */
  extensionAsked(
    sessionId: string,
    ask: ExtensionAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<ExtensionAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: ExtensionChangeEntry = {
      kind: 'extension_change',
      id: this.host.nextId(live),
      ...ask,
      restore: null,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`extension:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const titles = [...new Set(ask.items.map((item) => item.title))]
    const body = ask.install
      ? t('attention.extensionInstall', { name: ask.install.title })
      : t('attention.extensionSwitch', { name: listOf(titles) })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.host.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
        id: entry.id,
      })
    }
    const answer = new Promise<ExtensionAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleExtension(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.extensionWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** An extension install or switch applied directly without asking: inline receipt with Undo. */
  extensionRecorded(
    sessionId: string,
    ask: ExtensionAsk,
    outcome: ExtensionChangeOutcome,
    restore: NonNullable<ExtensionChangeEntry['restore']>,
  ): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: ExtensionChangeEntry = {
      kind: 'extension_change',
      id: this.host.nextId(live),
      ...ask,
      restore: restore.length > 0 ? restore : null,
      expiresAt: 0,
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /**
   * A workflow version an agent's tool call brought in and a Full access session approved without
   * the user: one line in the thread naming the version, with a link to the workflow's page.
   */
  workflowApproved(sessionId: string, workflow: ApprovedWorkflowNotice): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const version = workflow.version ?? workflow.hash.slice(0, 8)
    const id = this.host.nextId(live)
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id,
          severity: 'info',
          title: t('notice.workflowApproved.title', { name: workflow.name, version }),
          description: t('notice.workflowApproved.description'),
          cause: 'workflow_approved',
          workflow: { ...workflow },
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    return id
  }

  /** A window's or device's answer to a pending extension card; the first one counts. */
  answerExtension(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'extension_change') {
      throw notFound(t('session.waiting.extensionChange.gone'))
    }
    if (entry.outcome !== null || !this.host.extensionWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.extensionChange.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleExtension(sessionId, entryId, { decision }, device)
  }

  /** Settles a confirmed extension card with its outcome, Undo snapshot, and optional updated preview. */
  extensionSettled(
    sessionId: string,
    entryId: string,
    outcome: ExtensionChangeOutcome,
    restore?: ExtensionChangeEntry['restore'],
    install?: ExtensionInstallPreview,
  ): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'extension_change') return
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          outcome,
          ...(restore !== undefined ? { restore } : {}),
          ...(install !== undefined ? { install } : {}),
        },
      },
    ])
  }

  /** Returns the Undo snapshot for a settled extension entry if it can still be undone. */
  extensionChange(
    sessionId: string,
    entryId: string,
  ): NonNullable<ExtensionChangeEntry['restore']> {
    this.host.recordOf(sessionId)
    const entry = this.host.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'extension_change') {
      throw notFound(t('session.waiting.extensionChange.noChange'))
    }
    if (
      entry.restore === null ||
      entry.outcome?.kind !== 'done' ||
      entry.outcome.undone ||
      entry.outcome.stale
    ) {
      throw new HostError('conflict', t('session.waiting.extensionChange.noUndo'))
    }
    return entry.restore
  }

  settleExtension(
    sessionId: string,
    entryId: string,
    answer: ExtensionAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.host.extensionWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`extension:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'extension_change' && entry.outcome === null) {
        if (answer.decision !== 'confirm') {
          const outcome: ExtensionChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.host.stopWaiting(live)
      if (live.record.origin === 'routine' && this.host.waitingCountOf(live) === 0) {
        this.host.deps.routine?.current?.waiting(live.id, false)
      }
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  /** A settings line's change, for its undo: the rows it set, once it was made and not undone. */
  settingsChange(sessionId: string, entryId: string): SettingChangeItem[] {
    this.host.recordOf(sessionId)
    const entry = this.host.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'settings_change') throw notFound(t('session.waiting.settings.noChange'))
    if (entry.outcome?.kind !== 'changed' || entry.outcome.undone || entry.outcome.stale) {
      throw new HostError('conflict', t('session.waiting.settings.noUndo'))
    }
    return entry.items
  }

  settleSettings(
    sessionId: string,
    entryId: string,
    answer: SettingsAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.host.settingsWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`settings:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'settings_change' && entry.outcome === null) {
        // Change is settled by what applying it gives; the card holds until then.
        if (answer.decision !== 'change') {
          const outcome: SettingsChangeOutcome = {
            kind: answer.decision === 'keep' ? 'declined' : answer.decision,
          }
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to create, change, delete or run a Routine: a card in the thread that waits for
   * the user as a permission request does, in every mode, and settles with their answer,
   * `expired` after `waitMs`, or `ended` with the turn. A Routine's own run waits for it too.
   */
  routineAsked(
    sessionId: string,
    ask: RoutineAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<RoutineAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: RoutineChangeEntry = {
      kind: 'routine_change',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`routine:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    const body = t(ROUTINE_ATTENTION[ask.action], { name: ask.routine.name })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.host.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
        id: entry.id,
      })
    }
    const answer = new Promise<RoutineAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleRoutine(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.routineWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A window's or a device's answer to a Routine card; the first one counts. */
  answerRoutine(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'routine_change') throw notFound(t('session.waiting.routine.gone'))
    if (entry.outcome !== null || !this.host.routineWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.routine.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleRoutine(sessionId, entryId, { decision }, device)
  }

  /** Records an immediately-applied Routine action in the thread without a confirmation wait. */
  routineApplied(sessionId: string, ask: RoutineAsk, outcome: RoutineChangeOutcome): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: RoutineChangeEntry = {
      kind: 'routine_change',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: this.host.now(),
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
    if (live.saved) this.host.persist(live)
    return entry.id
  }

  /** What became of a Routine card the user approved. */
  routineSettled(sessionId: string, entryId: string, outcome: RoutineChangeOutcome): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'routine_change') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  settleRoutine(
    sessionId: string,
    entryId: string,
    answer: RoutineAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.host.routineWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`routine:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'routine_change' && entry.outcome === null) {
        // Confirm is settled by what doing it gives; the card holds until then.
        if (answer.decision !== 'confirm') {
          const outcome: RoutineChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.host.stopWaiting(live)
      if (live.record.origin === 'routine' && this.host.waitingCountOf(live) === 0) {
        this.host.deps.routine?.current?.waiting(live.id, false)
      }
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to use an app for the first time in the session, which waits for the user in
   * its thread and marks the session as waiting, as a permission request does.
   */
  computerAppAsked(sessionId: string, requestId: number, app: ComputerApp): void {
    const live = this.host.live.get(sessionId)
    if (!live || this.host.appRequests.has(requestId)) return
    const entry: ComputerAppEntry = {
      kind: 'computer_app',
      id: this.host.nextId(live),
      requestId,
      appId: app.id,
      appName: app.name,
      ...(app.path ? { appPath: app.path } : {}),
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    live.apps.set(requestId, entry.id)
    this.host.appRequests.set(requestId, { sessionId, entryId: entry.id, answer: null })
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    if (
      live.record.origin === 'bot_work' &&
      live.record.bot &&
      this.host.deps.botWorkComputerAppRequested
    ) {
      this.host.deps.botWorkComputerAppRequested({
        workSessionId: live.id,
        workSessionTitle: this.host.titleOf(live),
        botId: live.record.bot.botId,
        requestId,
        app,
      })
      return
    }
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.computerApp', { app: app.name }),
      { id: entry.id },
    )
  }

  /**
   * Mirrors a pending local `bot_work` Computer Use app approval card into the Bot's main
   * conversation so the user can approve/deny it directly and wake the work session.
   */
  async mirrorComputerAppToBotMain(
    mainSessionId: string,
    requestId: number,
    app: ComputerApp,
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    const waiting = this.host.appRequests.get(requestId)
    if (!waiting || waiting.mirrored || !this.host.records.has(mainSessionId)) return null
    const mainLive = await this.host.revive(mainSessionId)
    if (this.host.appRequests.get(requestId) !== waiting || waiting.mirrored) return null
    const entry: ComputerAppEntry = {
      kind: 'computer_app',
      id: this.host.nextId(mainLive),
      requestId,
      appId: app.id,
      appName: app.name,
      ...(app.path ? { appPath: app.path } : {}),
      decision: null,
      workSessionId,
      workSessionTitle,
      after: agentEntryBefore(mainLive.thread),
    }
    mainLive.apps.set(requestId, entry.id)
    waiting.mirrored = { sessionId: mainSessionId, entryId: entry.id }
    this.host.emit(mainLive, [{ op: 'entry.add', entry }])
    const status = mainLive.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(mainLive, { status: 'awaiting_permission' })
    }
    this.host.touch(mainLive.id)
    this.host.persist(mainLive)
    if (this.host.live.has(workSessionId)) this.host.touch(workSessionId)
    this.host.updateBadge()
    this.host.deps.events.attention(
      mainLive.id,
      'permission',
      this.host.titleOf(mainLive),
      t('attention.computerApp', { app: app.name }),
      { id: entry.id },
    )
    return entry.id
  }

  /** The wait ended, so the card takes the answer, labelled with the device that gave it. */
  computerAppSettled(requestId: number, decision: ComputerAppAnswer): void {
    const waiting = this.host.appRequests.get(requestId)
    if (!waiting) return
    this.host.appRequests.delete(requestId)
    const device =
      decision !== 'timeout' && waiting.answer?.decision === decision ? waiting.answer.device : null
    const settleOn = (targetSessionId: string, targetEntryId: string) => {
      const live = this.host.live.get(targetSessionId)
      if (!live) return
      live.apps.delete(requestId)
      if (decision !== 'timeout') {
        live.appsAnswered.set(targetEntryId, device)
        if (live.appsAnswered.size > ANSWERS_KEPT) {
          live.appsAnswered.delete(live.appsAnswered.keys().next().value!)
        }
      }
      const entry = live.thread.byId[targetEntryId]
      if (entry?.kind === 'computer_app') {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: targetEntryId,
            changes: { decision, ...(device ? { device } : {}) },
          },
        ])
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
    }
    settleOn(waiting.sessionId, waiting.entryId)
    if (waiting.mirrored) {
      settleOn(waiting.mirrored.sessionId, waiting.mirrored.entryId)
    }
    this.host.updateBadge()
    if (waiting.mirrored) {
      this.host.deps.botWorkComputerRequestSettled?.(waiting.sessionId, `computer_app:${requestId}`)
    }
  }

  /**
   * A window's or a device's answer to a first use of an app. The first one counts and goes to the
   * call that asked, whose wait then settles the card; a later one hears where the first was given.
   */
  answerComputerApp(
    sessionId: string,
    entryId: string,
    decision: ComputerAppDecision,
    device?: FromDevice,
  ): number {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const requestId = live && [...live.apps].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.host.appRequests.get(requestId)
    const first = waiting?.answer
    if (live && (first || live.appsAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.app.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.appsAnswered.get(entryId) ?? null),
      })
    }
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.app.gone'))
    waiting.answer = { decision, device: device ?? null }
    return requestId
  }

  /**
   * An agent's call found computer use off or a permission missing: the setup waits in its thread
   * and marks the session as waiting, as a permission request does.
   */
  computerSetupAsked(sessionId: string, requestId: number, steps: ComputerSetupStep[]): void {
    const live = this.host.live.get(sessionId)
    if (!live || this.host.setupRequests.has(requestId)) return
    const entry: ComputerSetupEntry = {
      kind: 'computer_setup',
      id: this.host.nextId(live),
      requestId,
      steps,
      done: [],
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.setups.set(requestId, entry.id)
    this.host.setupRequests.set(requestId, { sessionId, entryId: entry.id, declinedBy: null })
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    if (
      live.record.origin === 'bot_work' &&
      live.record.bot &&
      this.host.deps.botWorkComputerSetupRequested
    ) {
      this.host.deps.botWorkComputerSetupRequested({
        workSessionId: live.id,
        workSessionTitle: this.host.titleOf(live),
        botId: live.record.bot.botId,
        requestId,
        steps,
      })
      return
    }
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.computerSetup'),
      { id: entry.id },
    )
  }

  /**
   * Mirrors a pending local `bot_work` Computer Use setup card into the Bot's main conversation
   * so the user can finish setup or decline directly without the work session timing out silently.
   */
  async mirrorComputerSetupToBotMain(
    mainSessionId: string,
    requestId: number,
    steps: ComputerSetupStep[],
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    const waiting = this.host.setupRequests.get(requestId)
    if (!waiting || waiting.mirrored || !this.host.records.has(mainSessionId)) return null
    const mainLive = await this.host.revive(mainSessionId)
    if (this.host.setupRequests.get(requestId) !== waiting || waiting.mirrored) return null
    const sourceEntry = this.host.live.get(waiting.sessionId)?.thread.byId[waiting.entryId]
    const done = sourceEntry?.kind === 'computer_setup' ? [...sourceEntry.done] : []
    const entry: ComputerSetupEntry = {
      kind: 'computer_setup',
      id: this.host.nextId(mainLive),
      requestId,
      steps,
      done,
      outcome: null,
      workSessionId,
      workSessionTitle,
      after: agentEntryBefore(mainLive.thread),
    }
    mainLive.setups.set(requestId, entry.id)
    waiting.mirrored = { sessionId: mainSessionId, entryId: entry.id }
    this.host.emit(mainLive, [{ op: 'entry.add', entry }])
    const status = mainLive.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(mainLive, { status: 'awaiting_permission' })
    }
    this.host.touch(mainLive.id)
    this.host.persist(mainLive)
    if (this.host.live.has(workSessionId)) this.host.touch(workSessionId)
    this.host.updateBadge()
    this.host.deps.events.attention(
      mainLive.id,
      'permission',
      this.host.titleOf(mainLive),
      t('attention.computerSetup'),
      { id: entry.id },
    )
    return entry.id
  }
}
