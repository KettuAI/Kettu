// Kettu's own events as plugins hear of them. A plugin is woken by an event its manifest names and
// is sent it only if it holds the permission that event needs. Most events are only told. The hooks
// may act, and each is held to a short deadline that Kettu never waits past: what a plugin attaches
// to a message or changes in it before it goes, which account a turn goes to, a tool it stops, and
// its answer to a permission request.

import type { SessionSummary } from '@shared/agent-host'
import { createRedactor } from '@shared/log/redact'
import type { PluginControls } from '@shared/plugin-controls'
import { PLUGIN_BEFORE_SEND_DEADLINE_MS } from '@shared/plugin-host'
import { PLUGIN_REF_LIMITS, type PluginMentionRef } from '@shared/plugin-refs'
import { hookPermissions, type PluginHookEvent } from '@shared/plugins'
import { PLUGIN_VIEW_LIMITS, type PluginAsker } from '@shared/plugin-views'
import type { PermissionOption, ToolEntry, ToolKind } from '@shared/thread'
import type { PluginActivityFact } from './activity'
import type { PluginRefs } from './refs'
import { CONTENT_PERMISSION as CONTENT, type PluginSessionInfos } from './session-info'
import { SessionWatch } from './session-watch'
import type { PluginUsageLimitWindow } from './usage-api'

/** The most of a message a plugin is sent, cut at its end. */
export const HOOK_TEXT_CHARS = 100_000
/** What one plugin may attach to one message. */
export const ATTACH_ITEMS = 5
export const ATTACH_ITEM_CHARS = 16_000
export const ATTACH_TOTAL_CHARS = 32_000
export const DENIAL_REASON_CHARS = 500
/** The longest message offered to be changed, and the longest one it may become. */
export const REWRITE_TEXT_CHARS = 250_000
export const HOLD_REASON_CHARS = 500
export const ROUTE_REASON_CHARS = 200
const FACT_CHARS = 4_000
/** Events waiting for one plugin; past it the newest are dropped. */
const QUEUE_LIMIT = 100

export interface PluginAttachment {
  pluginId: string
  /** The plugin's title, as the thread names it. */
  plugin: string
  title?: string
  text: string
  /** Why a mentioned item could not be added, when it could not; `text` is then empty. */
  failed?: string
  /** What the plugin itself said of that failure, when it said something. */
  detail?: string
}

export interface PluginDenial {
  pluginId: string
  plugin: string
  reason: string
}

/** A plugin's approval of a request, given by the rules the user turned on for it. */
export interface PluginApproval {
  pluginId: string
  plugin: string
}

export type PluginVerdict = { deny: PluginDenial } | { allow: PluginApproval }

/** A message as the plugins that may change it see it. */
export interface PluginMessage {
  text: string
  /** The command the user picked, which stays whatever a plugin does with the text. */
  command: string | null
  /** What goes with the message, which no plugin can take off it. */
  attachments: { kind: string; name: string }[]
}

export interface PluginEditor {
  pluginId: string
  plugin: string
}

/** What the plugins that may change messages did with one. */
export type PluginRewrite =
  | { held: PluginEditor & { reason: string } }
  | {
      held: null
      text: string
      /** The plugins that changed the text, in order; none when it is as the user wrote it. */
      by: PluginEditor[]
      attached: PluginAttachment[]
      /** The plugins that had their say about this message and are not asked again. */
      asked: ReadonlySet<string>
    }

/** An account a turn may go to: the one it would, or one that may stand in for it. */
export interface RouteCandidate {
  /** The account by its agent's id, as `usage.limits.list` names it. */
  agent: string
  name: string
  model: string | null
  /** Sessions of the account that are working now. */
  running: number
  /** How full its limits are; only for a plugin that may read usage. */
  limits: PluginUsageLimitWindow[]
}

export interface RouteOffer {
  current: RouteCandidate
  candidates: RouteCandidate[]
}

export interface PluginRoute extends PluginEditor {
  /** The agent id of the account it chose. */
  use: string
  reason: string
}

/** What a permission request asks for, as every agent's request shows it in its tool entry. */
export interface RequestFacts {
  /** The tool's title. */
  tool: string
  kind: ToolKind
  /** The command, for a request to run one. */
  command: string | null
  paths: string[]
}

const FAILURES: Readonly<Record<string, string>> = {
  timeout: 'it did not answer in time',
  unavailable: 'it was not available',
  disabled: 'it is turned off after crashing too often',
  crashed: 'it was stopped for passing a limit',
  not_found: 'it is no longer installed or no longer offers this item',
  too_large: 'the message already holds as much as plugins may add',
}

/** What the agent reads where a plugin attached to the user's message. */
export function attachmentText(item: PluginAttachment): string {
  if (item.failed !== undefined) {
    const why = FAILURES[item.failed] ?? 'it could not give it'
    return `[The plugin "${item.plugin}" could not add ${item.title ?? 'an item'} the user mentioned: ${why}.]`
  }
  return `[Added by the plugin "${item.plugin}"${item.title ? `: ${item.title}` : ''}]\n${item.text}`
}

/** The answer that refuses a request with the option that does, telling the agent who and why. */
export function denialAnswer(
  option: PermissionOption,
  denial: PluginDenial,
): { optionId: string; note?: string } {
  return option.note
    ? { optionId: option.id, note: `Denied by the plugin "${denial.plugin}": ${denial.reason}` }
    : { optionId: option.id }
}

/** The facts of a request from the tool entry it belongs to; undefined when it has none. */
export function requestFacts(tool: ToolEntry | undefined): RequestFacts {
  return {
    tool: tool?.title.slice(0, FACT_CHARS) ?? '',
    kind: tool?.toolKind ?? 'other',
    command:
      tool?.toolKind === 'execute' ? (tool.rawInput ?? tool.title).slice(0, FACT_CHARS) : null,
    paths: tool?.locations.map((location) => location.path.slice(0, FACT_CHARS)).slice(0, 20) ?? [],
  }
}

/** The plugin host, as the hooks use it. */
export interface HookClient {
  subscribers(
    event: string,
    needed: readonly string[],
  ): readonly { id: string; permissions: readonly string[] }[]
  activate(pluginId: string, trigger: string): Promise<void>
  deliverEvent(pluginId: string, name: string, payload: unknown): Promise<void>
  hookReply(
    pluginId: string,
    name: string,
    payload: unknown,
  ): Promise<{ answers: unknown[]; errors: string[] }>
}

export interface PluginHooksDeps {
  client: HookClient
  /** What the items the user mentioned add to a message. */
  refs: Pick<PluginRefs, 'content'>
  /** Sessions as each plugin may see them. */
  infos: Pick<PluginSessionInfos, 'one'>
  /** A plugin's title for the thread's lines; null when it is not installed. */
  title(pluginId: string): string | null
  /** What the user decided about a plugin on its page. */
  controls(pluginId: string): Readonly<PluginControls>
  /** The plugins in the order they were installed, which several of them answer in. */
  inOrder<T extends { id: string }>(plugins: readonly T[]): T[]
  record?(pluginId: string, fact: PluginActivityFact): void
  log(level: 'info' | 'warn', message: string): void
}

/** The events told of every session plugins may know of; the others only of the user's own. */
const OF_EVERY_SESSION: ReadonlySet<PluginHookEvent> = new Set([
  'session.created',
  'session.renamed',
  'session.archived',
  'session.unarchived',
  'session.activityChanged',
])

type Payload = Record<string, unknown>

interface Subscriber {
  id: string
  permissions: readonly string[]
}

interface Asked {
  answered: { id: string; permissions: readonly string[]; answers: unknown[] }[]
  /** The plugins that were too late or threw, which changes nothing but what may be approved. */
  missed: string[]
}

const said = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : ''

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class PluginHooks {
  private readonly queues = new Map<string, { tail: Promise<void>; pending: number }>()
  /** What the session manager tells of as its sessions change. */
  readonly watch: SessionWatch
  private readonly redact = createRedactor()

  constructor(private readonly deps: PluginHooksDeps) {
    this.watch = new SessionWatch({
      wants: (event) => this.wants(event),
      emit: (event, session, payload) => this.emit(event, session, payload),
      listeners: () => deps.client.subscribers('session.output', hookPermissions('session.output')),
      send: (pluginId, payload) => this.enqueue(pluginId, 'session.output', payload),
    })
  }

  /** Whether any plugin would be sent the event, so nothing is worked out when none would. */
  wants(event: PluginHookEvent): boolean {
    return this.listeners(event).length > 0
  }

  title(pluginId: string): string {
    return this.deps.title(pluginId) ?? pluginId
  }

  controls(pluginId: string): Readonly<PluginControls> {
    return this.deps.controls(pluginId)
  }

  /** The plugins sent an event. Asked for every change of a session, so it stays a lookup. */
  private listeners(event: PluginHookEvent): readonly Subscriber[] {
    const all = this.deps.client.subscribers(event, hookPermissions(event))
    return event === 'session.permissionRequested' ? all.filter((one) => this.mayAnswer(one)) : all
  }

  /** The same in the order they were installed, which is the order they are heard in. */
  private subscribers(event: PluginHookEvent): Subscriber[] {
    return this.deps.inOrder(this.listeners(event))
  }

  /** A plugin that only approves by rule sees no request until the user has let it. */
  private mayAnswer({ id, permissions }: Subscriber): boolean {
    return permissions.includes('requests.check') || this.mayApprove({ id, permissions })
  }

  private mayApprove({ id, permissions }: Subscriber): boolean {
    return permissions.includes('requests.decide') && this.deps.controls(id).approves
  }

  /**
   * Tells the plugins that hold the event's permission, none of them waited for. `payload` is
   * what the permission shows, and `content` is added only for a plugin that may read the
   * conversation. `extra` adds, by permission, what only a plugin that holds that one too may know.
   */
  emit(
    event: PluginHookEvent,
    session: SessionSummary | null,
    payload: Payload = {},
    content: Payload = {},
    extra: Readonly<Record<string, Payload>> = {},
  ): void {
    if (session && session.origin !== 'user' && !OF_EVERY_SESSION.has(event)) return
    if (session && event === 'session.turnEnded') this.watch.settle(session.id)
    for (const { id, permissions } of this.subscribers(event)) {
      const rest = {
        ...payload,
        ...(permissions.includes(CONTENT) ? content : {}),
        ...Object.assign(
          {},
          ...Object.keys(extra)
            .filter((permission) => permissions.includes(permission))
            .map((permission) => extra[permission]),
        ),
      }
      // The session as it is now, though its project's key may take a moment.
      const info = session ? this.deps.infos.one(session, permissions) : null
      void this.enqueue(id, event, async () => ({
        ...(info ? { session: await info } : {}),
        ...rest,
      }))
    }
  }

  /**
   * What the plugins that hold `prompt.attach` attach to a message, ready in time or left out. A
   * plugin sees the message's text only with `sessions.content` and the session only with
   * `sessions.summary`. `asked` had their say while the message could still be changed.
   */
  async attachments(
    session: SessionSummary,
    text: string,
    asked: ReadonlySet<string> = new Set(),
  ): Promise<PluginAttachment[]> {
    if (session.origin !== 'user') return []
    const { answered } = await this.ask(
      'session.beforeSend',
      this.subscribers('session.beforeSend').filter(
        ({ id, permissions }) => permissions.includes('prompt.attach') && !asked.has(id),
      ),
      async ({ permissions }) => ({
        sessionId: session.id,
        ...(await this.sessionFor(session, permissions)),
        ...(permissions.includes(CONTENT) ? { text: text.slice(0, HOOK_TEXT_CHARS) } : {}),
      }),
    )
    return answered.flatMap(({ id, answers }) => this.attached(id, answers))
  }

  /** The attachments among one plugin's answers, held to what one plugin may attach. */
  private attached(id: string, answers: readonly unknown[]): PluginAttachment[] {
    const plugin = this.title(id)
    const out: PluginAttachment[] = []
    let chars = 0
    for (const answer of answers) {
      const list = isRecord(answer) && Array.isArray(answer.attach) ? answer.attach : []
      for (const item of list as unknown[]) {
        if (!isRecord(item) || typeof item.text !== 'string' || item.text.trim() === '') continue
        if (out.length >= ATTACH_ITEMS) break
        const given = item.text.slice(0, ATTACH_ITEM_CHARS)
        if (chars + given.length > ATTACH_TOTAL_CHARS) break
        chars += given.length
        const title = said(item.title, 200)
        out.push({ pluginId: id, plugin, ...(title === '' ? {} : { title }), text: given })
      }
    }
    return out
  }

  /**
   * Shows a message to the plugins that hold `prompt.rewrite`, one after another in the order they
   * were installed, each seeing the text as the one before left it. Each has the deadline to
   * itself; a late or failed one changes nothing. The first that holds the message ends it.
   */
  async rewrite(session: SessionSummary, message: PluginMessage): Promise<PluginRewrite> {
    const unchanged = {
      held: null,
      text: message.text,
      by: [],
      attached: [],
      asked: new Set<string>(),
    }
    if (session.origin !== 'user') return unchanged
    const editors = this.subscribers('session.beforeSend').filter(({ permissions }) =>
      permissions.includes('prompt.rewrite'),
    )
    if (editors.length === 0) return unchanged
    if (message.text.length > REWRITE_TEXT_CHARS) {
      this.deps.log('warn', 'A message too long to be changed by plugins was sent as it is')
      return unchanged
    }
    // Loaded side by side, so the first one's deadline is not spent on loading the others.
    for (const { id } of editors) {
      this.deps.client.activate(id, 'session.beforeSend').catch(() => {})
    }
    let { text } = message
    const by: PluginEditor[] = []
    const attached: PluginAttachment[] = []
    const asked = new Set<string>()
    for (const editor of editors) {
      const { answered } = await this.ask(
        'session.beforeSend',
        [editor],
        async ({ permissions }) => ({
          sessionId: session.id,
          ...(await this.sessionFor(session, permissions)),
          text,
          command: message.command,
          attachments: message.attachments,
        }),
      )
      asked.add(editor.id)
      const answers = (answered[0]?.answers ?? []).filter(isRecord)
      const who = { pluginId: editor.id, plugin: this.title(editor.id) }
      for (const { hold } of answers) {
        if (!isRecord(hold)) continue
        const reason = said(hold.reason, HOLD_REASON_CHARS)
        if (reason !== '') return { held: { ...who, reason } }
      }
      const next = answers.map(({ rewrite }) => (isRecord(rewrite) ? rewrite.text : null))
      const changed = next.find((item): item is string => typeof item === 'string')
      if (changed !== undefined && changed !== text) {
        if (changed.trim() === '' || changed.length > REWRITE_TEXT_CHARS) {
          this.deps.log('warn', `${editor.id} gave an empty or too long message, which was ignored`)
        } else {
          text = changed
          by.push(who)
        }
      }
      if (editor.permissions.includes('prompt.attach')) {
        attached.push(...this.attached(editor.id, answers))
      }
    }
    return { held: null, text, by, attached, asked }
  }

  /**
   * What the items the user mentioned add to the message, each read from its plugin within its
   * deadline. An item that could not be read, or that would take the message past what plugins may
   * add, is still listed, with why, so the message and the agent say it was left out.
   */
  async mentions(
    session: SessionSummary,
    mentioned: readonly (PluginMentionRef & PluginAsker)[],
  ): Promise<PluginAttachment[]> {
    if (session.origin !== 'user') return []
    const read = await Promise.all(
      mentioned.slice(0, PLUGIN_REF_LIMITS.perMessage).map(async (ref) => ({
        ref,
        answer: await this.deps.refs.content(ref.pluginId, ref.source, ref.item, ref.locale),
      })),
    )
    let room: number = PLUGIN_REF_LIMITS.total
    return read.map(({ ref, answer }): PluginAttachment => {
      const base = {
        pluginId: ref.pluginId,
        plugin: this.title(ref.pluginId),
      }
      if (!answer.ok) {
        const { code } = answer.error
        const detail = answer.error.detail?.trim().slice(0, PLUGIN_VIEW_LIMITS.error)
        return { ...base, title: ref.name, text: '', failed: code, ...(detail ? { detail } : {}) }
      }
      const text = answer.content.text.slice(0, room)
      if (text === '') return { ...base, title: ref.name, text: '', failed: 'too_large' }
      room -= text.length
      return { ...base, title: answer.content.title ?? ref.name, text }
    })
  }

  /**
   * What the plugins say of a permission request. Any refusal wins over any approval. An approval
   * counts only from a plugin that holds `requests.decide` and that the user let approve on its
   * page, for a request that `may` be approved, and only once every plugin asked has answered:
   * one that is late might have refused. Anything else leaves the request to the user.
   */
  async check(
    session: SessionSummary,
    facts: RequestFacts,
    may: { approve: boolean } = { approve: false },
  ): Promise<PluginVerdict | null> {
    if (session.origin !== 'user') return null
    const canApprove = (one: Subscriber): boolean => may.approve && this.mayApprove(one)
    const { answered, missed } = await this.ask(
      'session.permissionRequested',
      this.subscribers('session.permissionRequested'),
      async (one) => ({
        sessionId: session.id,
        ...(await this.sessionFor(session, one.permissions)),
        request: facts,
        canApprove: canApprove(one),
      }),
    )
    const deny = this.denial(answered, facts)
    if (deny) return { deny }
    const approver = answered.find(
      (one) =>
        canApprove(one) && one.answers.some((item) => isRecord(item) && item.allow === 'once'),
    )
    if (!approver) return null
    // The switch may have been turned off while the plugins were asked.
    if (missed.length > 0 || !this.mayApprove(approver)) {
      this.deps.log('info', `An approval of ${approver.id} was left to the user`)
      return null
    }
    return { allow: { pluginId: approver.id, plugin: this.title(approver.id) } }
  }

  /** An approval was given in place of the user's answer, which goes into the plugin's activity. */
  approved(approval: PluginApproval, facts: RequestFacts): void {
    this.recordAnswer(approval.pluginId, facts)
  }

  /** What a plugin answered for the user, in its activity; a secret in a command is masked. */
  private recordAnswer(pluginId: string, facts: RequestFacts): void {
    this.deps.record?.(pluginId, {
      kind: 'approval',
      target: this.redact(facts.command ?? facts.tool),
    })
  }

  /**
   * The plugin that stops a tool before it runs, or wants the user asked first, when one that holds
   * `requests.check` does. Stopping it wins over asking.
   */
  async beforeTool(
    session: SessionSummary,
    facts: RequestFacts,
  ): Promise<{ stop: PluginDenial } | { ask: PluginDenial } | null> {
    if (session.origin !== 'user') return null
    const { answered } = await this.ask(
      'session.beforeTool',
      this.subscribers('session.beforeTool'),
      async ({ permissions }) => ({
        sessionId: session.id,
        ...(await this.sessionFor(session, permissions)),
        request: facts,
      }),
    )
    const stop = this.denial(answered, facts)
    if (stop) return { stop }
    const ask = this.denial(answered, facts, 'ask')
    return ask && { ask }
  }

  private denial(
    answered: Asked['answered'],
    facts: RequestFacts,
    key: 'deny' | 'ask' = 'deny',
  ): PluginDenial | null {
    for (const { id, answers } of answered) {
      for (const answer of answers) {
        const reason = isRecord(answer) ? said(answer[key], DENIAL_REASON_CHARS) : ''
        if (reason === '') continue
        const plugin = this.title(id)
        this.recordAnswer(id, facts)
        return { pluginId: id, plugin, reason }
      }
    }
    return null
  }

  private async sessionFor(
    session: SessionSummary,
    permissions: readonly string[],
  ): Promise<Payload> {
    if (!permissions.includes('sessions.summary')) return {}
    return { session: await this.deps.infos.one(session, permissions) }
  }

  /**
   * The account the first plugin that answers chose for a turn, among the ones it was offered.
   * An unknown or missing choice, a late answer and a failure all leave the turn where it was.
   * `session` is null for a new one.
   */
  async route(session: SessionSummary | null, offer: RouteOffer): Promise<PluginRoute | null> {
    if ((session && session.origin !== 'user') || offer.candidates.length === 0) return null
    const { answered } = await this.ask(
      'session.beforeRoute',
      this.subscribers('session.beforeRoute'),
      async ({ permissions }) => {
        const shown = ({ limits, ...one }: RouteCandidate) =>
          permissions.includes('usage.read') ? { ...one, limits } : one
        return {
          sessionId: session?.id ?? null,
          ...(session ? await this.sessionFor(session, permissions) : {}),
          current: shown(offer.current),
          candidates: offer.candidates.map(shown),
        }
      },
    )
    const offered = new Set([offer.current, ...offer.candidates].map(({ agent }) => agent))
    for (const { id, answers } of answered) {
      for (const answer of answers) {
        if (!isRecord(answer) || typeof answer.use !== 'string') continue
        const reason = said(answer.reason, ROUTE_REASON_CHARS)
        if (!offered.has(answer.use) || reason === '') {
          this.deps.log('warn', `${id} chose an account it was not offered, or gave no reason`)
          continue
        }
        return { pluginId: id, plugin: this.title(id), use: answer.use, reason }
      }
    }
    return null
  }

  /**
   * Asks every plugin given, all at once, and returns what the ones that answered within the
   * deadline said. The deadline counts from here and includes loading a plugin that was not
   * loaded: that plugin is left out this time and answers the next.
   */
  private async ask(
    event: PluginHookEvent,
    subscribers: readonly Subscriber[],
    payloadFor: (subscriber: Subscriber) => Promise<unknown>,
  ): Promise<Asked> {
    if (subscribers.length === 0) return { answered: [], missed: [] }
    let expired = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        expired = true
        resolve(null)
      }, PLUGIN_BEFORE_SEND_DEADLINE_MS)
    })
    const one = async (
      subscriber: Subscriber,
    ): Promise<{ answers: unknown[]; errors: string[] } | null> => {
      const { id } = subscriber
      try {
        const payload = payloadFor(subscriber)
        await this.deps.client.activate(id, event)
        const ready = await payload
        if (expired) return null
        return await this.deps.client.hookReply(id, event, ready)
      } catch (error) {
        this.deps.log('warn', `${id} was skipped for ${event}: ${(error as Error).message}`)
        return null
      }
    }
    const asked: Asked = { answered: [], missed: [] }
    const results = await Promise.all(
      subscribers.map(async (subscriber) => {
        const reply = await Promise.race([one(subscriber), late])
        if (reply === null && expired) {
          this.deps.log('warn', `${subscriber.id} did not answer ${event} in time and was skipped`)
        }
        return { subscriber, reply }
      }),
    )
    clearTimeout(timer)
    for (const { subscriber, reply } of results) {
      if (reply === null || reply.errors.length > 0) asked.missed.push(subscriber.id)
      if (reply !== null) asked.answered.push({ ...subscriber, answers: reply.answers })
    }
    return asked
  }

  /**
   * Tells one plugin an event that `trigger` wakes it for, in the order it hears the others and
   * without waiting for it; used for what is not one of Kettu's own events, such as a channel's.
   */
  tell(pluginId: string, trigger: string, event: string, payload: unknown): void {
    void this.enqueue(pluginId, event, payload, trigger)
  }

  /**
   * One plugin hears its events in the order they happened. Settles once the plugin has it, or
   * once it is clear that it will not.
   */
  private enqueue(
    pluginId: string,
    event: string,
    payload: unknown,
    trigger = event,
  ): Promise<void> {
    const queue = this.queues.get(pluginId) ?? { tail: Promise.resolve(), pending: 0 }
    this.queues.set(pluginId, queue)
    if (queue.pending >= QUEUE_LIMIT) {
      this.deps.log('warn', `${pluginId} is too far behind and missed ${event}`)
      return Promise.resolve()
    }
    queue.pending++
    queue.tail = queue.tail.then(async () => {
      try {
        await this.deps.client.activate(pluginId, trigger)
        const ready: unknown =
          typeof payload === 'function' ? await (payload as () => Promise<unknown>)() : payload
        await this.deps.client.deliverEvent(pluginId, event, ready)
      } catch (error) {
        this.deps.log(
          'warn',
          `${pluginId} could not be told of ${event}: ${(error as Error).message}`,
        )
      } finally {
        queue.pending--
      }
    })
    return queue.tail
  }
}
