import type {
  BotChannelBotSummary,
  BotInboundInput,
  BotInboundResult,
  ConnectorSessionResult,
  PluginLocale,
  PluginProviderSummary,
  ProjectAddInput,
  ProjectAddResult,
  RemoteForwardOpenInput,
  RemoteForwardTunnel,
  RemoteHostSummary,
  RemoteInboxSendInput,
  RemoteInboxSendResult,
  RemoteInboxStatus,
  RemotePortSummary,
  RemoteStreamSendInput,
  SessionInfo,
  SessionLimits,
  SessionQueueItem,
  SessionsListOptions,
  SessionsReadOptions,
  SlotItem,
  SessionTurn,
  UiTone,
  UsageBucket,
  UsageLimitsListOptions,
  UsageLimitsListResult,
  ViewsRefreshOptions,
  WorkspaceAgent,
  WorkspaceArtifact,
  WorkspaceBot,
  WorkspaceCommand,
  WorkspaceMcpServer,
  WorkspaceProject,
  WorkspaceRole,
  WorkspaceRoutine,
  WorkspaceTask,
  WorkspaceWorkflow,
} from './index.d.ts'

export interface RecordedFetchRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
  raw?: string
  timeoutMs?: number
  download?: boolean
  /** What `network.upload` sent; `body` and `raw` are then left out. */
  upload?: RecordedUpload
}

export interface RecordedUpload {
  /** The form field, or undefined when the bytes are the whole body. */
  field?: string
  name: string
  contentType: string
  fields: Record<string, string>
  bytes: Buffer
}

export interface FakeFetchResponse {
  status?: number
  headers?: Record<string, string>
  body?: unknown
}

export interface FakeWsSocket {
  id: string
  url: string
  headers: Record<string, string>
  open: boolean
}

export interface RecordedWsFrame {
  id: string
  data: string
  encoding: 'text' | 'base64'
}

/** A session of a test: its id, and what matters of the rest. */
export type TestSession = Partial<SessionInfo> & { id: string }

/** What Kettu holds in a test, by the list that returns it. */
export interface TestWorkspace {
  projects?: WorkspaceProject[]
  tasks?: WorkspaceTask[]
  workflows?: WorkspaceWorkflow[]
  routines?: WorkspaceRoutine[]
  artifacts?: WorkspaceArtifact[]
  agents?: WorkspaceAgent[]
  mcpServers?: WorkspaceMcpServer[]
  commands?: WorkspaceCommand[]
  roles?: WorkspaceRole[]
  bots?: WorkspaceBot[]
}

export interface PluginHarnessOptions {
  /** Initial non-secret settings keyed by setting key. */
  settings?: Record<string, string | boolean>
  /** Initial secret settings keyed by secret key. */
  secrets?: Record<string, string | null>
  /** Initial per-connection Bot channel credentials keyed by connection id. */
  credentials?: Record<string, Record<string, string>>
  /** Initial persisted plugin storage entries. */
  storage?: Record<string, unknown>
  /** Initial UI locale returned by `app.locale` (default `"en"`). */
  locale?: PluginLocale
  /** Initial color mode returned by `app.colorMode` (default `"light"`). */
  colorMode?: 'light' | 'dark' | null
  /** How many pages of its own `ui.postMessage` finds open (default 1). */
  openPages?: number
  /** Initial deterministic clock timestamp in epoch milliseconds. */
  now?: number
  /** Handler answering `network.fetch`, `network.download` and `network.upload` calls. */
  fetch?: (req: RecordedFetchRequest) => FakeFetchResponse | Promise<FakeFetchResponse>
  /** Handler invoked on `network.ws.open`. */
  wsOpen?: (socket: FakeWsSocket) => void | Promise<void>
  /** Handler invoked on `network.ws.send`. */
  wsSend?: (frame: RecordedWsFrame) => void
  /**
   * The sessions `sessions.list` filters and `sessions.get` finds; what one leaves out is filled
   * in. Give `projectPath`, an activity's `title` and a plan's `step` as well: the plugin gets
   * them only with the permission they need, as in Kettu.
   */
  sessions?: TestSession[]
  /** Dynamic handler for `sessions.list`. */
  sessionsList?: (
    options: SessionsListOptions,
  ) =>
    | TestSession[]
    | { sessions: TestSession[] }
    | Promise<TestSession[] | { sessions: TestSession[] }>
  /** The conversations `sessions.read` and `sessions.search` read, by session id. */
  turns?: Record<string, SessionTurn[]>
  /** Dynamic handler for `sessions.read`. */
  sessionsRead?: (
    options: SessionsReadOptions,
  ) =>
    | { total: number; turns: SessionTurn[]; moreBefore: number | null }
    | Promise<{ total: number; turns: SessionTurn[]; moreBefore: number | null }>
  /** Dynamic handler for `sessions.start`. */
  sessionsStart?: (options: {
    prompt: string
    project?: string
    agent?: string
    mode?: string
    title?: string
  }) => SessionInfo | Promise<SessionInfo>
  /** Dynamic handler for `sessions.send`. */
  sessionsSend?: (options: {
    id: string
    text: string
    now?: boolean
  }) =>
    | { id: string; delivered: 'sent' | 'queued' | 'steered' | 'interrupted' }
    | Promise<{ id: string; delivered: 'sent' | 'queued' | 'steered' | 'interrupted' }>
  /** What waits in a session, by its id, for `sessions.queue` and `sessions.clearQueue`. */
  sessionQueues?: Record<string, SessionQueueItem[]>
  /** What the user set on the plugin's page, for `sessions.limits`; no limits by default. */
  sessionLimits?: Partial<SessionLimits>
  /**
   * Acts as a Kettu from before roles: `bots.list` answers without `roles: true`, and a message's
   * `key`, `keyTitle`, `role` and `fromBot` are left out of `inbounds`, as nothing reads them.
   */
  olderKettu?: boolean
  /** Handler answering `bots.list`; the harness adds `roles: true` unless `olderKettu` is set. */
  botsList?: (options: { channel: string; connection?: string }) => {
    bots: BotChannelBotSummary[]
    defaultBotId: string | null
  }
  /**
   * Handler answering `bots.inbound`. Without it, or when it returns nothing, a message is answered
   * as on a new connection: one from a bot is ignored, and so is one whose role the channel does not
   * list or suggests to ignore.
   */
  botsInbound?: (
    message: BotInboundInput,
  ) => BotInboundResult | undefined | Promise<BotInboundResult | undefined>
  /** Handler answering `connector.session`. */
  connectorSession?: () => ConnectorSessionResult | Promise<ConnectorSessionResult>
  /** Handler invoked on `requests.answer`. */
  answer?: (input: {
    request: string
    decision: 'allow_once' | 'deny'
    from?: string
  }) => void | Promise<void>
  /** Handler answering `remote.hosts.list`. */
  remoteHosts?: () => RemoteHostSummary[] | Promise<RemoteHostSummary[]>
  /** Handler answering `remote.forward.listPorts`. */
  remoteForwardListPorts?: (hostId: string) => RemotePortSummary[] | Promise<RemotePortSummary[]>
  /** Handler answering `remote.forward.open`. */
  remoteForwardOpen?: (
    params: RemoteForwardOpenInput,
  ) => RemoteForwardTunnel | Promise<RemoteForwardTunnel>
  /** Handler invoked on `remote.forward.close`. */
  remoteForwardClose?: (tunnelId: string) => void | Promise<void>
  /** Handler answering `remote.inbox.status`. */
  remoteInboxStatus?: () => RemoteInboxStatus | Promise<RemoteInboxStatus>
  /** Handler answering `remote.inbox.send`. */
  remoteInboxSend?: (
    params: RemoteInboxSendInput,
    file: { url: string; bytes: Buffer },
  ) => RemoteInboxSendResult | Promise<RemoteInboxSendResult>
  /** Handler invoked on `remote.stream.send`. */
  remoteStreamSend?: (params: RemoteStreamSendInput) => void | Promise<void>
  /** Static subscription quota accounts returned by `usage.limits.list`. */
  usageLimits?: UsageLimitsListResult['accounts']
  /** Dynamic handler for `usage.limits.list`. */
  usageLimitsList?: (
    options: UsageLimitsListOptions,
  ) => UsageLimitsListResult | Promise<UsageLimitsListResult>
  /** What `usage.buckets.list` pages through; what one leaves out is filled in. */
  usageBuckets?: (Partial<UsageBucket> & { quarterMs: number })[]
  /** What the calls of `workspace.*` return. */
  workspace?: TestWorkspace
  /** Configured model providers returned by `providers.list`. */
  providers?: PluginProviderSummary[]
  /** Handler answering `projects.add`. */
  projectsAdd?: (input: ProjectAddInput) => ProjectAddResult | Promise<ProjectAddResult>
}

export interface PluginHarnessClock {
  now: number
  timers: Array<{ id: number; at: number; callback: () => void }>
  next: number
}

export interface PluginTestHarness {
  manifest: Record<string, unknown>
  entry: Record<string, unknown>
  call: (call: string, ...args: unknown[]) => Promise<unknown>
  exports: Record<string, unknown>
  requests: RecordedFetchRequest[]
  answers: Array<{ request: string; decision: 'allow_once' | 'deny'; from?: string }>
  inbounds: BotInboundInput[]
  handed: (handle: string) => { url: string; bytes: Buffer } | undefined
  channelStatuses: unknown[]
  wsSockets: Map<string, FakeWsSocket>
  wsSent: RecordedWsFrame[]
  remoteSent: RemoteStreamSendInput[]
  projectAdditions: ProjectAddInput[]
  /** What each `views.refresh` named, in the order they were called. */
  refreshes: ViewsRefreshOptions[]
  /** What `ui.postMessage` said to the plugin's pages, in order. */
  posted: Array<{ message: unknown; view?: string; frame?: string }>
  /** What the plugin did to sessions, in order: every `sessions.*` call that changes one. */
  sessionActions: Array<{ call: string; options: Record<string, unknown> }>
  logs: Array<{ level: string; text: string }>
  statuses: Array<string | null>
  quotaInvalidations: number[]
  /** Every notice `ui.toast` showed, in order. */
  toasts: Array<{ text: string; tone: UiTone }>
  /** The badge on each `sidebar.page` entry, by its id. */
  badges: Map<string, number | true>
  /** What each entry was set to show with `ui.setItem`, by its id, or `id/session` for one session. */
  items: Map<string, SlotItem | SlotItem[]>
  /**
   * What the script opened. Emit `slot.run`, `view.action`, `action.run` or `ui.message` to give it a
   * click: a session or an artifact opens only then, and a view opened without one is only offered.
   */
  opened: Array<
    | { kind: 'view'; view: string; params: Record<string, string>; clicked: boolean }
    | { kind: 'session'; id: string }
    | { kind: 'artifact'; id: string }
  >
  storage: Map<string, unknown>
  clock: PluginHarnessClock
  setSetting: (key: string, value: string | boolean) => void
  setSecret: (key: string, value: string | null) => void
  setCredentials: (connection: string, values: Record<string, string>) => void
  /**
   * Emits an event. For `botChannel.reply` and `botChannel.send`, give each of `payload.files` its
   * `bytes` (a string or a Buffer): the listener gets a handle and the size instead, which work
   * until it settles, and no files at all when the channel does not declare `outboundFiles`.
   */
  emit: (event: string, payload?: unknown) => Promise<unknown[]>
  /**
   * The first answer to a hook. The `roles` one gives to `botChannel.test` are checked and kept for
   * its connection, like those reported with `bots.channelStatus`.
   */
  hook: (event: string, payload?: unknown) => Promise<unknown>
  tool: (toolName: string, args?: unknown) => Promise<unknown>
  advance: (ms: number) => Promise<void>
  pendingTimers: () => number
}

export interface InlinePluginSource {
  manifest: Record<string, unknown>
  source: string
  filename?: string
}

/** Loads a plugin directory containing `plugin.json` and its script into an isolated sandbox harness. */
export declare function loadPlugin(
  pluginDir: string,
  options?: PluginHarnessOptions,
): PluginTestHarness

/** Loads an in-memory manifest and script string into an isolated sandbox harness. */
export declare function loadPluginFromSource(
  input: InlinePluginSource,
  options?: PluginHarnessOptions,
): PluginTestHarness
