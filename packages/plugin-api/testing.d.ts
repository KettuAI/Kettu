import type {
  AddedExtension,
  AgentRegistration,
  BotChannelBotSummary,
  BotInboundInput,
  BotInboundResult,
  ConnectorSessionResult,
  KettuCalls,
  KettuEvents,
  KettuToolCallOptions,
  KettuToolPart,
  PluginFilePath,
  ModelAnswer,
  ModelQuestion,
  NetworkListener,
  PluginCaller,
  PluginLocale,
  PluginProgram,
  PluginProgramResult,
  PluginProviderSummary,
  ProjectAddInput,
  ProjectAddResult,
  ProviderRegistration,
  PluginModelChoice,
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
  SessionPlanStep,
  SessionQueueItem,
  SessionsListOptions,
  SessionsReadOptions,
  SlotItem,
  SessionTurn,
  UiTone,
  UsageBucket,
  SystemAbilities,
  SystemNotice,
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
  /** The body in parts, one for each `network.read` after `network.open`; in place of `body`. */
  parts?: (string | Buffer)[]
}

/** A request a test sends to one of the plugin's listeners. */
export interface FakeListenerRequest {
  method?: string
  /** `/` by default; may have a `?`. */
  path?: string
  headers?: Record<string, string>
  /** Text, bytes, or any value, which is sent as JSON. */
  body?: unknown
}

export interface FakeListenerAnswer {
  status: number
  headers: Record<string, string>
  body: string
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

/** Files by their path, as text or bytes. A folder is there when a file is in it. */
export type TestFiles = Record<string, string | Uint8Array>

/** The files of the test's computer, to look at and to change as somebody else would. */
export interface PluginTestFiles {
  /** A file's text, or null when it is not there; `at` is what the plugin passes to `files.read`. */
  text(at: PluginFilePath): string | null
  bytes(at: PluginFilePath): Buffer | null
  /**
   * Changes a file, or removes it with null, and sends `files.changed` to the watches that cover
   * it. What the plugin changes itself is sent 200 ms later on the test's clock: see `advance`.
   */
  change(at: PluginFilePath, content: string | Uint8Array | null): Promise<void>
  /** What `files.delete` moved to the trash, in order. */
  trashed: string[]
}

/** What the plugin passed to `process.run` or `process.start`. */
export type RecordedCommand = PluginProgram & { input?: string; timeoutMs?: number }

/** A program of `process.start`, which a test speaks for. */
export interface TestProgram {
  id: string
  pid: number
  options: PluginProgram
  startedAt: number
  running: boolean
  /** All that `process.write` sent. */
  input: string
  inputEnded: boolean
  /** Sends `process.output`. */
  output(text: string, stream?: 'stdout' | 'stderr'): Promise<void>
  /** Ends it and sends `process.exit`. */
  exit(exitCode?: number, signal?: string | null): Promise<void>
}

/** The plugin's own program, which a test speaks for. */
export interface TestNative {
  running: boolean
  /** How often it was started. */
  starts: number
  /** What `native.send` sent, in order. */
  sent: unknown[]
  /** Starts it as Kettu does by itself with `start: "auto"`. */
  start(): Promise<void>
  /** Writes one message, which sends `native.message`. */
  say(message: unknown): Promise<void>
  /**
   * Ends it by itself and sends `native.exited`, with the outcome `ended` when left out. With
   * `restarting` it runs again at once.
   */
  exit(how?: Partial<KettuEvents['native.exited']>): Promise<void>
}

type GitCall = Extract<keyof KettuCalls, `git.${string}`>

export type RecordedGitCall = {
  [Call in GitCall]: { call: Call; options: KettuCalls[Call]['args'][0] }
}[GitCall]

/** What calls of `git.*` answer: the answer, or a function of what the plugin passed. */
export type TestGit = {
  [Call in GitCall]?:
    | KettuCalls[Call]['result']
    | ((
        options: KettuCalls[Call]['args'][0],
      ) => KettuCalls[Call]['result'] | Promise<KettuCalls[Call]['result']>)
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

/** A `tools.call` the plugin made, once its name, permission and session were checked. */
export interface RecordedToolCall {
  name: string
  input: Record<string, unknown>
  options: KettuToolCallOptions
}

export interface FakeToolAnswer {
  text?: string
  data?: unknown
  failed?: boolean
  /** What `tools.read` then gives in parts. */
  parts?: Array<{ kind: KettuToolPart['kind']; mimeType: string; body: Buffer | string }>
}

export type HarnessSettingValue = string | boolean | number | string[] | PluginModelChoice | null

export interface PluginHarnessOptions {
  /** Initial non-secret settings keyed by setting key. */
  settings?: Record<string, HarnessSettingValue>
  /** Initial secret settings keyed by secret key. */
  secrets?: Record<string, string | null>
  /** Initial per-connection Bot channel credentials keyed by connection id. */
  credentials?: Record<string, Record<string, string>>
  /** Initial persisted plugin storage entries. */
  storage?: Record<string, unknown>
  /** The computer's language, returned by `app.locale` (default `"en"`). */
  locale?: PluginLocale
  /** Initial color mode returned by `app.colorMode` (default `"light"`). */
  colorMode?: 'light' | 'dark' | null
  /** How many pages of its own `ui.postMessage` finds open (default 1). */
  openPages?: number
  /** Initial deterministic clock timestamp in epoch milliseconds. */
  now?: number
  /**
   * Handler answering `network.fetch`, `network.open`, `network.start`, `network.download` and
   * `network.upload` calls.
   */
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
  /** The steps `sessions.plan` gives of a session in `sessions`, by its id. */
  sessionPlans?: Record<string, SessionPlanStep[]>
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
  /**
   * The files `files.*` works on, kept in memory: by project key, by session id, and by absolute
   * path for a plugin with `files.anywhere`. A `folder` or `file` setting that `settings` or
   * `setSetting` gives a path opens what `anywhere` has there; the home folder is `/home/you`.
   */
  files?: {
    projects?: Record<string, TestFiles>
    sessions?: Record<string, TestFiles>
    anywhere?: TestFiles
  }
  /** Handler answering `process.run`. What it leaves out is of a program that wrote nothing and ended well. */
  processRun?: (
    program: RecordedCommand,
  ) => Partial<PluginProgramResult> | void | Promise<Partial<PluginProgramResult> | void>
  /** Handler invoked on `process.start`, before the plugin gets the program's id. */
  processStart?: (program: TestProgram) => void | Promise<void>
  /** Handler invoked when the plugin's own program starts, before `native.start` resolves. */
  nativeStart?: (native: TestNative) => void | Promise<void>
  /** Handler invoked on `native.send`, which can answer with `native.say`. */
  nativeSend?: (message: unknown, native: TestNative) => void | Promise<void>
  /**
   * What calls of `git.*` answer. One that is left out acts on a repository on `main` without
   * changes, history or a pull request.
   */
  git?: TestGit
  /** Handler answering `models.ask`: the text, or the answer with more about it. */
  modelsAsk?: (
    question: ModelQuestion,
  ) =>
    | string
    | ({ text: string } & Partial<ModelAnswer>)
    | Promise<string | ({ text: string } & Partial<ModelAnswer>)>
  /** Handler answering `projects.add`. */
  projectsAdd?: (input: ProjectAddInput) => ProjectAddResult | Promise<ProjectAddResult>
  /** The tool a `tools.call` runs; without it every tool answers with nothing. */
  toolsCall?: (call: RecordedToolCall) => FakeToolAnswer | Promise<FakeToolAnswer>
  /** What `system.available` answers, all true by default; false acts as a Kettu without a desktop. */
  system?: false | Partial<SystemAbilities>
  /** Kinds of notifications the user turned off, by the `id` of their `notice.kind` entry. */
  kindsOff?: string[]
  /** The text on the clipboard at first. */
  clipboard?: string
  /** Combinations another app has, which `system.shortcuts.register` refuses. */
  takenShortcuts?: string[]
  /** The other plugins there are, by the name `plugins.call` takes, with their functions. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each takes what it says it does
  plugins?: Record<string, Record<string, (args: any) => unknown>>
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
  /** The listeners open now, by name. */
  listening: Map<string, NetworkListener & { origins: string[]; hosts: string[] }>
  /** Sends a request to a listener of the plugin's and gives its whole answer. */
  request: (name: string, request?: FakeListenerRequest) => Promise<FakeListenerAnswer>
  /** What `models.ask` was asked. */
  questions: ModelQuestion[]
  /** What the plugin registered, by the id it gave. */
  providers: Map<string, ProviderRegistration>
  agents: Map<string, AgentRegistration>
  remoteSent: RemoteStreamSendInput[]
  projectAdditions: ProjectAddInput[]
  files: PluginTestFiles
  /** What the plugin ran with `process.run` and `process.start`, in order. */
  commands: RecordedCommand[]
  /** The programs of `process.start`, those that ended too. */
  programs: TestProgram[]
  /** The program of the plugin's own. */
  native: TestNative
  /** Every call of `git.*`, in order. */
  gitCalls: RecordedGitCall[]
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
   * A page or a file opens with `system.open`, also after `clickNotice` and `pressShortcut`.
   */
  opened: Array<
    | { kind: 'view'; view: string; params: Record<string, string>; clicked: boolean }
    | { kind: 'session'; id: string }
    | { kind: 'artifact'; id: string }
    | {
        kind: 'compose'
        text?: string
        project?: string | null
        workflowId?: string
        focus: boolean
      }
    | { kind: 'url'; url: string }
    | { kind: 'file'; project: string; path: string }
  >
  storage: Map<string, unknown>
  clock: PluginHarnessClock
  setSetting: (key: string, value: HarnessSettingValue) => void
  setSecret: (key: string, value: string | null) => void
  /** The notifications that show. */
  notices: Array<SystemNotice & { id: string }>
  /** The key combinations the plugin holds. */
  shortcuts: Set<string>
  /** The text on the clipboard now. */
  clipboard: () => string
  /** The user clicks a notification, which sends `system.notificationClicked` if it has an `onClick`. */
  clickNotice: (id: string) => Promise<void>
  /** The user presses a combination the plugin holds. */
  pressShortcut: (accelerator: string) => Promise<void>
  /** Calls a function the manifest names under `provides`, as the plugin `from` would. */
  callAs: (from: PluginCaller['from'], fn: string, args?: unknown) => Promise<unknown>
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
  /**
   * Calls one of the plugin's own tools; `session` is the one whose agent does, which the tool
   * gets as its second argument.
   */
  tool: (toolName: string, args?: unknown, context?: { session?: string }) => Promise<unknown>
  /** What the plugin called with `tools.call`. */
  toolCalls: RecordedToolCall[]
  /** What the plugin added with `extensions.*` and did not take back. */
  extensions: AddedExtension[]
  /** Moves the clock on, with the timers and the wakes of `background` that are due by then. */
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
