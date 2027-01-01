// Main's side of the browser tools: the pages BrowserViews holds, who uses each of them, and the
// DevTools protocol layer that drives them, as one service the agent host talks to.

import { randomUUID } from 'node:crypto'
import type {
  BrowserCallAnswer,
  BrowserCallResult,
  BrowserToolError,
  BrowserToolName,
  SessionBrowserEngine,
} from '@shared/browser'
import { BROWSER_NO_WINDOW, BROWSER_TOOL_NAMES, MAX_SESSION_TABS } from '@shared/browser'
import {
  CONTROL_WAIT_MS,
  ControlWait,
  IDLE_CONTROL,
  SURFACE_ACCESS_WAIT_MS,
  SurfaceControls,
  type ControlOutcome,
  type SurfaceControl,
} from '@shared/control'
import { BrowserCdp, ToolFailure, waitFailure } from './cdp'
import {
  builtinBrowserTarget,
  formatBrowserTargetsText,
  type ExternalBrowserManager,
} from './external'
import { ExternalScreenshotHelper, type ExternalScreenshotTimings } from './external-screenshot'
import { listTabs, tabsText } from './tabs'
import type { CdpTargetLike } from './transport'
import {
  fingerprintLocalUploadFiles,
  uploadFingerprintsMatch,
  validateLocalUploadFiles,
  type UploadFileFingerprint,
  type ValidateUploadFilesOptions,
} from './upload'
import type { NavigateResult } from './pane'
import { NoBrowserWindowError, type BrowserViews } from './views'

/** 单次文件上传审批令牌最长保留时长（覆盖审批卡等待窗口 + 重试缓冲）。 */
const UPLOAD_APPROVAL_TTL_MS = SURFACE_ACCESS_WAIT_MS + 60_000
/** 待确认上传审批记录的防泄漏容量上限。 */
const MAX_PENDING_UPLOADS = 128

interface PendingUploadApproval {
  id: string
  sessionId: string
  url: string
  site: string
  origin: string
  /** Canonical absolute paths locked at approval time to prevent path or symlink swaps. */
  paths: string[]
  /** SHA-256 content hashes and stat metadata locked at approval time to stop TOCTOU content swaps. */
  fingerprints: UploadFileFingerprint[]
  createdAt: number
}

export interface BrowserToolsDeps {
  views: BrowserViews
  /** Optional external desktop browser manager (Chrome 144+ native remote debugging). */
  external?: ExternalBrowserManager
  /** Who uses a page changed, so the pane, the label and the overlay draw it. */
  controlChanged(sessionId: string, state: SurfaceControl): void
  /** The user handed a page back after holding it for `durationMs`, for the session's thread. */
  handedBack?(sessionId: string, durationMs: number): void
  /** The user answered a step on a page while no `browser_ask_user` call waited for it. */
  askAnswered?(sessionId: string, outcome: ControlOutcome): void
  /** The agent acted on a page, at a point or on it as a whole. */
  acted?(sessionId: string, at: { x: number; y: number } | null, click: boolean): void
  /** The first navigation of a session opened its page: the pane may show it. */
  opened(sessionId: string): void
  log(level: 'warn' | 'error', message: string): void
  /** A call waits for the user to answer a new origin: its own time limit covers that wait. */
  waiting?(callId: number, waiting: boolean): void
  /** 可选覆盖本机文件上传校验器（默认校验本机磁盘真实文件）。 */
  validateUploadFiles?: (
    rawPaths: unknown,
    options?: ValidateUploadFilesOptions,
  ) => ReturnType<typeof validateLocalUploadFiles>
  /** Optional override for upload file content fingerprinting (defaults to local SHA-256 + stat). */
  fingerprintUploadFiles?: typeof fingerprintLocalUploadFiles
  /** Optional timing overrides for external browser screenshot stall recovery (tests). */
  externalScreenshotTimings?: ExternalScreenshotTimings
}

function isName(value: string): value is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(value)
}

export class BrowserTools {
  readonly controls: SurfaceControls
  readonly cdp: BrowserCdp
  /** Sessions that already had their page opened for an agent's navigation. */
  private readonly opened = new Set<string>()
  /** Sessions currently running an agent-initiated `browser_tabs(close)` so it does not abort itself. */
  private readonly closingByAgent = new Set<string>()
  /** Incremented whenever a session's tab/panel closes so calls mid-readyAgentTab fail as `gone`. */
  private readonly closeGeneration = new Map<string, number>()
  /** 单次文件上传待审批令牌表（消费即删除，绝不跨次复用）。 */
  private readonly pendingUploads = new Map<string, PendingUploadApproval>()
  /** Isolated Bot work sessions permanently locked to Kettu built-in browser. */
  private readonly isolatedSessions = new Set<string>()
  /** Stalled-screenshot recovery and occluded capture fallback for external CDP targets. */
  private readonly externalScreenshots: ExternalScreenshotHelper

  constructor(private readonly deps: BrowserToolsDeps) {
    this.externalScreenshots = new ExternalScreenshotHelper(deps.externalScreenshotTimings)
    deps.external?.setIsolationCheck((sessionId) => this.isIsolated(sessionId))
    const useExternal = (sessionId: string): boolean => this.useExternal(sessionId)
    this.controls = new SurfaceControls({
      changed: (sessionId, state) => {
        deps.controlChanged(sessionId, state)
        if (useExternal(sessionId)) {
          deps.external?.controlChanged(sessionId, state)
        } else {
          // A hidden page a turn uses renders fully; it throttles again once the turn ended.
          deps.views.setDriving(sessionId, state.kind !== 'idle')
        }
      },
      handedBack: (sessionId, ms) => deps.handedBack?.(sessionId, ms),
      askAnswered: (sessionId, outcome) => deps.askAnswered?.(sessionId, outcome),
    })
    this.cdp = new BrowserCdp({
      tab: (sessionId) =>
        useExternal(sessionId)
          ? (deps.external?.agentTab(sessionId) ?? null)
          : deps.views.agentTab(sessionId),
      tabContents: (tabId) => {
        const externalTarget = deps.external?.tabTarget(tabId)
        return externalTarget
          ? this.externalScreenshots.observeTarget(tabId, externalTarget)
          : deps.views.tabContents(tabId)
      },
      load: async (sessionId, url, options) => {
        if (useExternal(sessionId) && deps.external) {
          // External desktop browsers render in their own window; never force-open Kettu's side panel.
          return deps.external.load(sessionId, url, options)
        }
        const result = await deps.views.load(sessionId, url)
        if (!result.ok) throw refused(result)
        this.firstOpen(sessionId)
        return result
      },
      back: async (sessionId) => {
        if (useExternal(sessionId) && deps.external) {
          return deps.external.back(sessionId)
        }
        const result = await deps.views.backAndWait(sessionId)
        if (!result.ok) throw refused(result)
        return result
      },
      reload: async (sessionId) => {
        if (useExternal(sessionId) && deps.external) {
          return deps.external.reload(sessionId)
        }
        const result = await deps.views.reloadAndWait(sessionId)
        if (!result.ok) throw refused(result)
        return result
      },
      tabs: (sessionId, args) =>
        useExternal(sessionId) && deps.external
          ? this.externalTabs(sessionId, args)
          : this.tabs(sessionId, args),
      resize: (tabId, size) =>
        deps.external?.tabTarget(tabId)
          ? deps.external.resize(tabId, size)
          : deps.views.resizeAgentTab(tabId, size),
      controls: this.controls,
      pointScale: (tabId) =>
        deps.external?.tabTarget(tabId) ? Promise.resolve(1) : deps.views.pointScale(tabId),
      unpinch: (tabId) => (deps.external?.tabTarget(tabId) ? null : deps.views.unpinch(tabId)),
      steady: (tabId, capture, options) => {
        const externalTarget = deps.external?.tabTarget(tabId)
        if (!externalTarget) return deps.views.steady(tabId, capture, options)
        return this.externalScreenshots.steady(tabId, externalTarget, capture, {
          ...options,
          log: (level, message) => deps.log(level, message),
        })
      },
      acted: (sessionId, at, click) => {
        if (!useExternal(sessionId)) deps.acted?.(sessionId, at, click)
      },
      prepareTab: async (sessionId) => {
        const generation = this.closeGeneration.get(sessionId) ?? 0
        if (useExternal(sessionId) && deps.external) {
          await deps.external.readyAgentTab(sessionId)
        } else {
          await deps.views.readyAgentTab(sessionId)
        }
        if ((this.closeGeneration.get(sessionId) ?? 0) !== generation) {
          throw waitFailure(new ControlWait('gone'))
        }
      },
      verifyOrigin: async (sessionId, _tool, _phase, approvedOrigin) => {
        if (!useExternal(sessionId) || !deps.external) return null
        return deps.external.verifyActiveTabOrigin(sessionId, approvedOrigin)
      },
      setInjecting: (tabId, active) =>
        deps.external?.setInputInjecting(tabId, active) ?? Promise.resolve(),
      log: (level, message) => deps.log(level, message),
    })
  }

  /** The state of a session's controlled tab. */
  control(sessionId: string): SurfaceControl {
    return this.controls.state(sessionId)
  }

  /** The control state scoped to a specific tab of `sessionId` (`idle` for non-controlled tabs). */
  controlForTab(sessionId: string, tabId: string): SurfaceControl {
    return this.currentControlledTab(sessionId) === tabId
      ? this.controls.state(sessionId)
      : IDLE_CONTROL
  }

  /** A tab's page was made: its debugger's events flow to the tab's buffers from here on. */
  watch(tabId: string, contents: CdpTargetLike): void {
    this.cdp.watch(tabId, contents)
  }

  /** A tab's debugger was reattached after a stall: re-enable CDP domains without re-binding listeners. */
  reattached(tabId: string, contents: CdpTargetLike): void {
    this.cdp.reattached(tabId, contents)
  }

  /** Take over, from the label, the pill or the bubble: the controlled tab is the user's until Hand back. */
  takeOver(sessionId: string, tabId?: string | null): boolean {
    if (tabId !== undefined && tabId !== null && this.currentControlledTab(sessionId) !== tabId) {
      return false
    }
    return this.controls.takeOver(sessionId)
  }

  /** Reverts an ambiguous tab-switch detach takeover without emitting a user handedBack note. */
  revertTakeOver(sessionId: string, tabId?: string | null): boolean {
    if (tabId !== undefined && tabId !== null && this.currentControlledTab(sessionId) !== tabId) {
      return false
    }
    return this.controls.revertTakeOver(sessionId)
  }

  /** Hand back: the agent goes on, and its waiting calls with it. */
  handBack(sessionId: string, tabId?: string | null): boolean {
    if (tabId !== undefined && tabId !== null && this.currentControlledTab(sessionId) !== tabId) {
      return false
    }
    return this.controls.handBack(sessionId)
  }

  /** Done or Skip on the step the agent asked for, from the label, the pill or the thread. */
  answerAsk(sessionId: string, outcome: ControlOutcome, tabId?: string | null): boolean {
    if (tabId !== undefined && tabId !== null && this.currentControlledTab(sessionId) !== tabId) {
      return false
    }
    return this.controls.answer(sessionId, outcome)
  }

  private isIsolated(sessionId: string, explicitIsolated = false): boolean {
    return (
      explicitIsolated ||
      this.isolatedSessions.has(sessionId) ||
      this.deps.views.isReadOnly(sessionId)
    )
  }

  private effectiveEngine(sessionId: string, explicitIsolated = false): SessionBrowserEngine {
    const isolated = this.isIsolated(sessionId, explicitIsolated)
    if (!this.deps.external) return 'builtin'
    return this.deps.external.engineOf(sessionId, { isolated })
  }

  private useExternal(sessionId: string, explicitIsolated = false): boolean {
    return (
      this.deps.external !== undefined &&
      this.effectiveEngine(sessionId, explicitIsolated) !== 'builtin'
    )
  }

  private currentControlledTab(sessionId: string): string | null {
    return this.useExternal(sessionId)
      ? (this.deps.external?.agentTab(sessionId) ?? null)
      : this.deps.views.agentTab(sessionId)
  }

  /** The turn that used the session's page ended: the page is nobody's, and waiting calls end. */
  turnEnded(sessionId: string): void {
    this.controls.turnEnded(sessionId)
    this.deps.external?.turnEnded(sessionId)
  }

  /** The agent host went away: no turn uses any page now. */
  endTurns(sessionIds: readonly string[] = this.controls.keys()): void {
    for (const sessionId of sessionIds) {
      this.controls.turnEnded(sessionId)
      this.deps.external?.turnEnded(sessionId)
    }
  }

  /** Whether an input event a tab's page reports right now is the agent's own. */
  isInjecting(tabId: string): boolean {
    return this.cdp.isInjecting(tabId)
  }

  /** 在外部浏览器异步导航/标签操作的关键步骤前二次核验控制权，用户接管后立即等待。 */
  gateControl(sessionId: string): Promise<void> {
    return this.cdp.waitForControl(sessionId)
  }

  /** A tab's page opened a dialog, which views.ts answered at once. */
  dialogOpened(tabId: string, type: string, accepted: boolean): void {
    this.cdp.dialogOpened(tabId, type, accepted)
  }

  /** A tab's page hit a navigation notice (such as an approved POST needing resubmission). */
  navigationNotice(tabId: string, message: string): void {
    this.cdp.navigationNotice(tabId, message)
  }

  /** The session's page crashed or stopped responding: its call in flight fails now. */
  pageFailed(sessionId: string, kind: 'crashed' | 'unresponsive', message: string): void {
    this.cdp.pageFailed(sessionId, kind, message)
  }

  /** A tab's page is gone: nothing more reads its events. */
  forgetTab(tabId: string): void {
    this.externalScreenshots.forgetTab(tabId)
    this.cdp.forget(tabId)
  }

  /** The agent's current tab closed while other tabs stay open: end control and wake waiters. */
  agentTabClosed(sessionId: string): void {
    this.bumpClosed(sessionId)
    this.controls.forget(sessionId)
    if (!this.closingByAgent.has(sessionId)) this.cdp.pageClosed(sessionId)
  }

  /**
   * The user closed the browser side panel while holding takeover control: release takeover at
   * once and tell any waiting call that the browser closed. Non-takeover states stay untouched.
   */
  releaseTakeover(sessionId: string): boolean {
    if (this.controls.state(sessionId).kind !== 'you') return false
    this.bumpClosed(sessionId)
    this.controls.forget(sessionId)
    this.cdp.pageClosed(sessionId)
    this.opened.delete(sessionId)
    return true
  }

  /** The session's browser is gone: nothing more drives it. */
  forget(sessionId: string): void {
    this.bumpClosed(sessionId)
    this.controls.forget(sessionId)
    if (!this.closingByAgent.has(sessionId)) this.cdp.pageClosed(sessionId)
    this.deps.external?.forget(sessionId)
    this.isolatedSessions.delete(sessionId)
    this.opened.delete(sessionId)
    for (const [id, pending] of this.pendingUploads) {
      if (pending.sessionId === sessionId) this.pendingUploads.delete(id)
    }
  }

  private bumpClosed(sessionId: string): void {
    if (!this.closingByAgent.has(sessionId)) {
      this.closeGeneration.set(sessionId, (this.closeGeneration.get(sessionId) ?? 0) + 1)
    }
  }

  /**
   * Runs a call the agent host forwarded, and answers its result or error. `waiting` hears that
   * the call waits on a new origin, in place of `deps.waiting`, for a call of another host's.
   */
  async call(
    callId: number,
    sessionId: string,
    tool: string,
    args: Record<string, unknown>,
    projectPath = '',
    waiting?: (waiting: boolean) => void,
    allowTab?: string,
    options?: {
      allowTarget?: string
      allowUpload?: string
      isolated?: boolean
      strictOrigins?: boolean
    },
  ): Promise<BrowserCallAnswer> {
    const startedAt = Date.now()
    if (!isName(tool)) {
      return error('invalid', `Unknown browser tool ${tool}.`)
    }
    const isolated = this.isIsolated(sessionId, options?.isolated === true)
    if (isolated) {
      this.deps.external?.markIsolated(sessionId)
      this.isolatedSessions.add(sessionId)
    }
    if (tool === 'browser_targets') {
      return this.inspectTargets(sessionId, isolated)
    }
    if (tool === 'browser_select_target') {
      const target = typeof args.target === 'string' ? args.target : ''
      if (target.trim() === '') return error('invalid', 'target must not be empty.')
      return this.selectTarget(sessionId, target, isolated, options?.allowTarget)
    }
    // 若用户在进入新会话前已在扩展里暂存了共享标签，普通会话首次调用浏览器工具时自动认领并切至桌面扩展引擎。
    if (this.deps.external && !isolated && this.deps.external.hasPendingSharedTabs()) {
      await this.deps.external.claimPendingSharedTabs(sessionId)
    }
    const external = this.useExternal(sessionId, isolated) ? this.deps.external! : null
    if (external) {
      // Read-only / isolated Bot work sessions must never drive the user's real desktop browser.
      if (isolated) {
        return error(
          'not_allowed',
          'Isolated Bot sessions cannot control your desktop browser. Use Kettu built-in browser instead.',
        )
      }
      if (tool === 'browser_upload_file' && external.engineOf(sessionId) === 'extension') {
        return error(
          'unavailable',
          'browser_upload_file is not supported in Desktop extension mode because the extension debugger bridge cannot inject local files directly. Use browser_ask_user to ask the user to choose the file manually, or switch to Kettu built-in browser or Chrome direct (autoconnect) with browser_select_target.',
        )
      }
      if (allowTab) external.allowTab(sessionId, allowTab, true)
      const theirs = external.userTabFor(sessionId, tool, args)
      if (theirs) {
        return {
          error: {
            code: 'needs_allow',
            message: `The user opened the tab "${theirs.title}", so they must allow you to use it.`,
            tab: theirs,
          },
        }
      }
    } else {
      // Every built-in browser tool requires a live desktop window to host native views.
      if (!this.deps.views.hasWindow()) {
        return error('unavailable', BROWSER_NO_WINDOW)
      }
      // The user's tabs are theirs: the agent host asks them, then sends the call again with the tab.
      if (allowTab) this.deps.views.allowTab(sessionId, allowTab, true)
      const theirs = this.deps.views.userTabFor(sessionId, tool, args)
      if (theirs) {
        return {
          error: {
            code: 'needs_allow',
            message: `The user opened the tab "${theirs.title}", so they must allow you to use it.`,
            tab: theirs,
          },
        }
      }
    }
    // The page's rules read the project its always-allowed sites are stored under.
    this.deps.views.setProject(sessionId, projectPath)
    if (options?.strictOrigins !== undefined) {
      this.deps.views.setStrictOrigins(sessionId, options.strictOrigins)
    }
    // A wait for a new origin and a wait for the user may overlap; the call's limit grows while
    // either lasts, and main's execution timeout pauses for the same duration.
    const report = waiting ?? ((on: boolean) => this.deps.waiting?.(callId, on))
    let waits = 0
    const waitListeners = new Set<(waiting: boolean) => void>()
    const wait = (on: boolean): void => {
      waits = Math.max(0, waits + (on ? 1 : -1))
      if (waits === (on ? 1 : 0)) {
        report(on)
        for (const listener of waitListeners) listener(on)
      }
    }
    this.deps.views.setOriginWait(sessionId, callId, wait)
    const generation = this.closeGeneration.get(sessionId) ?? 0
    try {
      // `browser_ask_user` 需要读取当前页面网址交由用户完成步骤；其余操作统一在 `controls.begin()` 拿到控制权后
      // 再执行 `prepareTab`，避免用户接管期间偷偷重新附加外部调试器或抢占焦点。
      if (tool === 'browser_ask_user') {
        if (external) await external.readyAgentTab(sessionId)
        else await this.deps.views.readyAgentTab(sessionId)
        if ((this.closeGeneration.get(sessionId) ?? 0) !== generation) {
          throw waitFailure(new ControlWait('gone'))
        }
      }
      const waitOpts = {
        // 以调用进入主进程的时刻起算等待截止时间，确保前置准备与分片等待总耗时控制在 CONTROL_WAIT_MS 安全预算内。
        deadline: startedAt + CONTROL_WAIT_MS,
        waiting: wait,
      }
      const callOpts = {
        isWaiting: () => waits > 0,
        onWaitChange: (listener: (waiting: boolean) => void) => {
          waitListeners.add(listener)
          return () => waitListeners.delete(listener)
        },
      }
      if (tool === 'browser_upload_file') {
        const validate = this.deps.validateUploadFiles ?? validateLocalUploadFiles
        const fingerprint = this.deps.fingerprintUploadFiles ?? fingerprintLocalUploadFiles
        this.prunePendingUploads()
        if (!options?.allowUpload) {
          const files = await validate(args.paths, { baseDir: projectPath })
          const target = await this.cdp.inspectUpload(
            sessionId,
            args,
            files.length,
            waitOpts,
            callOpts,
          )
          const fingerprints = await fingerprint(files)
          const approvedFiles = files.map((file, index) => ({
            ...file,
            size: fingerprints[index]!.size,
          }))
          const id = randomUUID()
          this.pendingUploads.set(id, {
            id,
            sessionId,
            url: target.url,
            site: target.site,
            origin: target.origin,
            paths: approvedFiles.map((file) => file.path),
            fingerprints,
            createdAt: Date.now(),
          })
          return {
            error: {
              code: 'needs_allow',
              message: `Uploading ${approvedFiles.length} local file${approvedFiles.length === 1 ? '' : 's'} to ${target.site} requires explicit user approval.`,
              upload: {
                id,
                site: target.site,
                url: target.url,
                files: approvedFiles,
              },
            },
          }
        }
        const pending = this.pendingUploads.get(options.allowUpload)
        this.pendingUploads.delete(options.allowUpload)
        const tokenValid =
          pending !== undefined &&
          pending.sessionId === sessionId &&
          Date.now() - pending.createdAt <= UPLOAD_APPROVAL_TTL_MS
        if (!tokenValid) {
          return error(
            'not_allowed',
            'Upload approval is missing, expired, already used, or does not match the local files. Call browser_upload_file again to request approval.',
          )
        }
        const verifyApprovedFiles = async () => {
          let currentFiles: Awaited<ReturnType<typeof validateLocalUploadFiles>>
          let currentFingerprints: UploadFileFingerprint[]
          try {
            currentFiles = await validate(args.paths, { baseDir: projectPath })
            currentFingerprints = await fingerprint(currentFiles)
          } catch {
            throw new ToolFailure(
              'not_allowed',
              'Approved local files changed or became unavailable before upload. Call browser_upload_file again to request approval.',
            )
          }
          const pathsMatch =
            pending.paths.length === currentFiles.length &&
            pending.paths.every((expected, index) => expected === currentFiles[index]!.path)
          if (!pathsMatch || !uploadFingerprintsMatch(pending.fingerprints, currentFingerprints)) {
            throw new ToolFailure(
              'not_allowed',
              'Local file contents changed after upload approval. Call browser_upload_file again to request approval.',
            )
          }
          return currentFiles.map((file, index) => ({
            ...file,
            size: currentFingerprints[index]!.size,
          }))
        }
        const files = await verifyApprovedFiles()
        const result = await this.cdp.call(sessionId, tool, args, waitOpts, {
          ...callOpts,
          upload: {
            files,
            approvedOrigin: pending.origin,
            verifyFiles: async () => {
              await verifyApprovedFiles()
            },
          },
        })
        return {
          result: {
            text: result.text,
            value: result.value,
          },
        }
      }
      const result = await this.cdp.call(sessionId, tool, args, waitOpts, callOpts)
      return {
        result: {
          text: result.text,
          value: result.value,
          ...(result.image ? { image: result.image } : {}),
          ...(result.imageMimeType ? { imageMimeType: result.imageMimeType } : {}),
        },
      }
    } catch (caught) {
      if (caught instanceof ToolFailure) return error(caught.code, caught.message)
      if (caught instanceof NoBrowserWindowError) return error('unavailable', caught.message)
      this.deps.log('warn', `Browser call ${tool} failed: ${(caught as Error).message}`)
      return error('invalid', (caught as Error)?.message ?? String(caught))
    } finally {
      this.deps.views.setOriginWait(sessionId, callId, null)
    }
  }

  /** 处理 `browser_targets`：查询当前会话生效引擎/目标与已连接外部浏览器 Profile 列表。 */
  private async inspectTargets(sessionId: string, isolated: boolean): Promise<BrowserCallAnswer> {
    const builtinOnline = this.deps.views.hasWindow()
    if (this.deps.external) {
      return {
        result: await this.deps.external.inspectTargets(sessionId, { isolated, builtinOnline }),
      }
    }
    const currentTarget = builtinBrowserTarget(builtinOnline)
    const value = {
      engine: 'builtin' as const,
      defaultEngine: 'builtin' as const,
      isolated,
      currentTarget,
      targets: [],
    }
    return {
      result: {
        text: formatBrowserTargetsText(value),
        value,
      },
    }
  }

  /** 处理 `browser_select_target`：切换当前会话绑定的浏览器目标，校验隔离边界与审批门禁。 */
  private async selectTarget(
    sessionId: string,
    target: string,
    isolated: boolean,
    allowTarget?: string,
  ): Promise<BrowserCallAnswer> {
    const builtinOnline = this.deps.views.hasWindow()
    if (this.deps.external) {
      const answer = await this.deps.external.selectTarget(sessionId, target, {
        isolated,
        builtinOnline,
        allowTarget,
      })
      if ('result' in answer && this.deps.external.engineOf(sessionId) === 'builtin') {
        this.deps.views.reattachVisibleWindow?.(sessionId)
      }
      return answer
    }
    const lower = target.trim().toLowerCase()
    if (isolated && lower !== 'builtin') {
      return error(
        'not_allowed',
        'Isolated Bot work sessions are restricted to Kettu built-in browser and cannot switch to an external desktop browser.',
      )
    }
    if (lower === 'builtin') {
      const currentTarget = builtinBrowserTarget(builtinOnline)
      return {
        result: {
          text: 'This session is already bound to Kettu built-in browser.',
          value: {
            switched: false,
            engine: 'builtin',
            isolated,
            currentTarget,
          },
        },
      }
    }
    return error(
      'unavailable',
      `No external desktop browser targets are available for "${target.trim()}". Call browser_targets first to see available targets.`,
    )
  }

  /** `browser_tabs`: what the agent's tabs are, and its new, selected or closed one. */
  private async tabs(sessionId: string, args: Record<string, unknown>): Promise<BrowserCallResult> {
    const views = this.deps.views
    if (!views.hasWindow()) throw new ToolFailure('unavailable', BROWSER_NO_WINDOW)
    const action = args.action
    const at = (index: unknown): string => {
      const { tabs } = views.agentTabs(sessionId)
      const tab = typeof index === 'number' ? tabs[index] : undefined
      if (!tab) {
        throw new ToolFailure(
          'invalid',
          `There is no tab ${String(index)}. List the tabs with browser_tabs to see their indexes.`,
        )
      }
      return tab.id
    }
    let done: string
    switch (action) {
      case 'list':
        done = 'The browser’s tabs:'
        break
      case 'new': {
        let created: string | null
        try {
          created = views.agentNewTab(sessionId)
        } catch (caught) {
          if (caught instanceof NoBrowserWindowError) {
            throw new ToolFailure('unavailable', caught.message)
          }
          throw caught
        }
        if (created === null) {
          throw new ToolFailure(
            'invalid',
            `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
          )
        }
        this.firstOpen(sessionId)
        done = 'Opened a blank tab, now your current tab. Open a page in it with browser_navigate.'
        break
      }
      case 'select': {
        const id = at(args.index)
        try {
          await views.agentSelectTab(sessionId, id)
        } catch (caught) {
          if (caught instanceof NoBrowserWindowError) {
            throw new ToolFailure('unavailable', caught.message)
          }
          throw caught
        }
        done = `Switched to tab ${String(args.index)}, now your current tab.`
        break
      }
      case 'close': {
        const id = args.index === undefined ? views.agentTab(sessionId) : at(args.index)
        if (id === null) throw new ToolFailure('no_page', 'The browser has no tab to close.')
        this.closingByAgent.add(sessionId)
        try {
          views.closeTab(sessionId, id)
        } finally {
          this.closingByAgent.delete(sessionId)
        }
        done = 'Closed the tab.'
        break
      }
      default:
        throw new ToolFailure('invalid', 'action must be list, new, select or close.')
    }
    const { tabs, current } = views.agentTabs(sessionId)
    const listed = listTabs(tabs, current)
    return {
      text: `${done}\n${tabsText(listed)}`,
      value: { tabs: listed },
    }
  }

  private async externalTabs(
    sessionId: string,
    args: Record<string, unknown>,
  ): Promise<BrowserCallResult> {
    const external = this.deps.external!
    if (args.action === 'close') {
      this.closingByAgent.add(sessionId)
      try {
        return await external.tabs(sessionId, args)
      } finally {
        this.closingByAgent.delete(sessionId)
      }
    }
    return external.tabs(sessionId, args)
  }

  private firstOpen(sessionId: string): void {
    if (this.opened.has(sessionId)) return
    this.opened.add(sessionId)
    this.deps.opened(sessionId)
  }

  private prunePendingUploads(now = Date.now()): void {
    for (const [id, pending] of this.pendingUploads) {
      if (now - pending.createdAt > UPLOAD_APPROVAL_TTL_MS) {
        this.pendingUploads.delete(id)
      }
    }
    while (this.pendingUploads.size > MAX_PENDING_UPLOADS) {
      const oldest = this.pendingUploads.keys().next().value
      if (oldest === undefined) break
      this.pendingUploads.delete(oldest)
    }
  }
}

function error(code: BrowserToolError['code'], message: string): BrowserCallAnswer {
  return { error: { code, message } }
}

/** A navigation that did not end: the user refused its site, or the page failed. */
function refused(result: Extract<NavigateResult, { ok: false }>): ToolFailure {
  return new ToolFailure(result.code ?? 'navigation_failed', result.error)
}
