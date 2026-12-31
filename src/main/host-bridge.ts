// Electron 主进程通用跨机调度桥：将 AgentHost 发起的跨主机发现、新建、追发/插话、
// 分页历史、停止、归档与重命名调用经 HostSessions 路由到已配对远端主机，并对旧版目标机自动降级。

import { randomUUID } from 'node:crypto'
import type { AgentStatus, KettuRole, Project, SessionSummary } from '@shared/agent-host'
import { countHostWorkingSessions } from '@shared/bots'
import {
  resolveRemoteHostTargetProjects,
  resolveToolAgentStatus,
  type HostBridgeAnswer,
  type HostBridgeCall,
  type HostBridgeTarget,
  type HostTargetAgent,
  type RemoteAgentCatalog,
  type RemoteHistoryTurn,
  type RemoteSessionInspect,
  type RemoteSessionSummary,
  type RemoteToolDelivery,
  type RemoteToolMarkReadResult,
  type RemoteToolStopResult,
  type RemoteToolSwitchAgentResult,
  type RemoteToolUnarchiveResult,
} from '@shared/host-dispatch'
import { formatPortErrorMessage, isPortError } from '@shared/port-rpc'
import { hostDisplayName, isHostOnDemandStandby, type HostStatus } from '@shared/remote/hosts'
import type { SessionSnapshot } from '@shared/thread'
import { remoteHostSupportsArchivedSessionsLazy } from './bot-remote-dispatch'
import { ATTACHMENT_UPDATE_HINT, botMessageNeedsUpdate, messageNeedsUpdate } from './outdated-host'

/** 将 AgentStatus 映射为统一跨机目标视图里的可用状态。 */
function bridgeAgentStatus(status: AgentStatus): HostTargetAgent['status'] | null {
  return resolveToolAgentStatus(status)
}

/** 判断远程调用错误是否属于旧版目标机尚未实现的新 RPC 方法。 */
function isUnsupportedMethodError(error: unknown): boolean {
  if (isPortError(error)) {
    if (error.code === 'unknown_method' || error.code === 'not_found') return true
    if (error.code === 'invalid_params' && /unknown method|not supported/i.test(error.message)) {
      return true
    }
  }
  const message = formatPortErrorMessage(error)
  return /unknown method|method not found|not implemented|no handler/i.test(message)
}

/** Whether the peer has the method and only misses the session it was asked about. */
function isSessionMissing(error: unknown): boolean {
  return (
    isPortError(error) &&
    error.code === 'not_found' &&
    !/unknown method|method not found|not implemented|no handler/i.test(error.message)
  )
}

/** Whether a remote call error indicates the peer host is offline or disconnected. */
function isOfflineError(error: unknown): boolean {
  if (
    isPortError(error) &&
    (error.code === 'host_offline' ||
      error.code === 'host_restarted' ||
      error.code === 'unavailable')
  ) {
    return true
  }
  const message = formatPortErrorMessage(error)
  return /offline|closed|disconnect|unavailable|not open/i.test(message)
}

/**
 * Per-host probe timeout for remote target discovery (well under the 10s bridge timeout) so one
 * hung or reconnecting peer degrades only itself without dropping healthy paired hosts.
 */
export const REMOTE_HOST_DISCOVERY_TIMEOUT_MS = 3_500

function settleWithinTimeout<T extends readonly unknown[]>(
  tasks: { [K in keyof T]: () => Promise<T[K]> },
  timeoutMs: number,
): Promise<{ [K in keyof T]: PromiseSettledResult<T[K]> }> {
  const count = tasks.length
  if (count === 0) {
    return Promise.resolve([] as unknown as { [K in keyof T]: PromiseSettledResult<T[K]> })
  }
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REMOTE_HOST_DISCOVERY_TIMEOUT_MS
  return new Promise((resolve) => {
    const timeoutError = new Error(`Remote host discovery timed out after ${effectiveTimeoutMs} ms`)
    const results: PromiseSettledResult<unknown>[] = Array.from({ length: count }, () => ({
      status: 'rejected' as const,
      reason: timeoutError,
    }))
    let remaining = count
    let finished = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (finished) return
      finished = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      resolve(results as { [K in keyof T]: PromiseSettledResult<T[K]> })
    }
    timer = setTimeout(finish, effectiveTimeoutMs)
    timer.unref?.()

    for (let i = 0; i < count; i++) {
      let promise: Promise<unknown>
      try {
        promise = Promise.resolve(tasks[i]!())
      } catch (error) {
        promise = Promise.reject(error)
      }
      promise.then(
        (value) => {
          if (finished) return
          results[i] = { status: 'fulfilled', value }
          remaining -= 1
          if (remaining === 0) finish()
        },
        (reason: unknown) => {
          if (finished) return
          results[i] = { status: 'rejected', reason }
          remaining -= 1
          if (remaining === 0) finish()
        },
      )
    }
  })
}

function pairedHosts(hosts: readonly HostStatus[]): HostStatus[] {
  return hosts.filter(
    (host) =>
      !host.removed &&
      !(
        host.connection.state === 'stopped' &&
        (host.connection.reason === 'removed' || host.connection.reason === 'other_account')
      ),
  )
}

/** A paired host as a target with nothing known of what runs there. */
function bareTarget(host: HostStatus, online: boolean): HostBridgeTarget {
  return {
    hostId: host.id,
    name: hostDisplayName(host),
    platform: host.platform,
    online,
    ...(!online && isHostOnDemandStandby(host) ? { onDemand: true as const } : {}),
    self: false,
    projects: [],
    agents: [],
    load: null,
  }
}

/** 构造所有已配对远程主机的统一目标快照（已配对主机默认透明列出项目与 Agent）。 */
export async function listBridgeTargets(params: {
  hosts: readonly HostStatus[]
  openHostIds: ReadonlySet<string>
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
  /** Per-host timeout (ms) for discovery probes; defaults to `REMOTE_HOST_DISCOVERY_TIMEOUT_MS`. */
  perHostTimeoutMs?: number
}): Promise<HostBridgeTarget[]> {
  const {
    hosts,
    openHostIds,
    callHost,
    perHostTimeoutMs = REMOTE_HOST_DISCOVERY_TIMEOUT_MS,
  } = params
  return Promise.all(
    pairedHosts(hosts).map(async (host): Promise<HostBridgeTarget> => {
      const online = openHostIds.has(host.id)
      if (!online) return bareTarget(host, false)
      const startedAt = Date.now()
      const [projRes, agentRes, sessRes] = await settleWithinTimeout(
        [
          () => callHost(host.id, 'projects.list', undefined) as Promise<Project[]>,
          () => callHost(host.id, 'agents.list', undefined) as Promise<AgentStatus[]>,
          () =>
            callHost(
              host.id,
              'sessions.list',
              // Only the running ones are counted, and the archived ones are most of a long list.
              remoteHostSupportsArchivedSessionsLazy(host) ? { excludeArchived: true } : {},
            ) as Promise<SessionSummary[]>,
        ] as const,
        perHostTimeoutMs,
      )
      const anyProbeSucceeded =
        projRes.status === 'fulfilled' ||
        agentRes.status === 'fulfilled' ||
        sessRes.status === 'fulfilled'
      if (!anyProbeSucceeded) return bareTarget(host, false)
      const rawProjects =
        projRes.status === 'fulfilled' && Array.isArray(projRes.value)
          ? projRes.value.filter((project) => !project.missing && !project.archivedAt)
          : []
      const remainingTimeoutMs = Math.max(0, perHostTimeoutMs - (Date.now() - startedAt))
      const projects = await resolveRemoteHostTargetProjects({
        hostId: host.id,
        platform: host.platform,
        projects: rawProjects,
        callHost,
        timeoutMs: remainingTimeoutMs,
      })
      const agents: HostTargetAgent[] =
        agentRes.status === 'fulfilled' && Array.isArray(agentRes.value)
          ? agentRes.value.flatMap((agent) => {
              const status = bridgeAgentStatus(agent)
              if (!status) return []
              return [
                {
                  id: agent.id,
                  name: agent.name,
                  harnessId: agent.harnessId,
                  harnessName: agent.harnessName,
                  ready: status === 'ready',
                  status,
                  mcp: agent.kettuServer?.runs !== false && agent.capabilities?.mcpHttp !== false,
                },
              ]
            })
          : []
      const workingSessions =
        sessRes.status === 'fulfilled' && Array.isArray(sessRes.value)
          ? countHostWorkingSessions(sessRes.value)
          : 0
      return {
        hostId: host.id,
        name: hostDisplayName(host),
        platform: host.platform,
        online: true,
        self: false,
        projects,
        agents,
        load: { cpuPct: null, memPct: null, workingSessions },
      }
    }),
  )
}

/** 从旧版目标机返回的 SessionSnapshot 合成基础 RemoteSessionInspect。 */
function inspectFromSnapshot(snap: SessionSnapshot): RemoteSessionInspect {
  const entries = snap.entries ?? []
  let lastReply: string | null = null
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry?.kind === 'agent' && entry.markdown.trim().length > 0) {
      lastReply = entry.markdown
      break
    }
  }
  const config = snap.session.config ?? []
  const modeOpt = config.find((opt) => opt.category === 'mode')
  const modelOpt = config.find((opt) => opt.category === 'model')
  const effortOpt = config.find((opt) => opt.category === 'thought_level')
  const labelOf = (opt: (typeof config)[number] | undefined) => {
    if (!opt || typeof opt.value !== 'string') return null
    const found = opt.choices?.find((item) => item.value === opt.value)
    return { id: opt.value, name: found?.name ?? opt.value }
  }
  const modelOptVal = typeof modelOpt?.value === 'string' ? modelOpt.value : null
  return {
    summary: {
      id: snap.session.id,
      title: snap.session.title,
      agentId: snap.session.agentId,
      projectPath: snap.session.projectPath,
      scratch: false,
      parentId: snap.session.parentId,
      origin: snap.session.origin,
      routine: snap.session.routine,
      bot: snap.session.bot ?? null,
      description: null,
      missing: false,
      status: snap.session.status,
      attention: 'none',
      permissionCount: 0,
      createdAt: snap.session.createdAt,
      updatedAt: snap.session.updatedAt,
      branch: null,
      pr: null,
      cache: null,
      model: modelOptVal,
      archivedAt: null,
      acpSessionId: snap.session.acpSessionId,
    },
    lastReply,
    mode: labelOf(modeOpt),
    choices: {
      model: labelOf(modelOpt),
      effort: labelOf(effortOpt),
    },
    held: snap.session.queuePaused && snap.session.queue.length > 0,
  }
}

/** 从旧版目标机返回的 SessionSnapshot 合成基础历史轮次列表。 */
function historyFromSnapshot(snap: SessionSnapshot): RemoteHistoryTurn[] {
  const turns: RemoteHistoryTurn[] = []
  let current: string[] = []
  let number = 0
  const flush = (): void => {
    if (current.length === 0) return
    number += 1
    turns.push({
      number,
      agentId: snap.session.agentId,
      agentName: snap.session.agentId,
      text: current.join('\n\n'),
    })
    current = []
  }
  for (const entry of snap.entries ?? []) {
    if (entry.kind === 'user') {
      flush()
      const text = entry.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
        .trim()
      if (text) current.push(`User:\n${text}`)
    } else if (entry.kind === 'agent' && entry.markdown.trim()) {
      current.push(`Assistant:\n${entry.markdown.trim()}`)
    }
  }
  flush()
  return turns
}

/** 处理来自 AgentHost 的通用跨机桥调用。 */
export async function handleHostBridgeCall(params: {
  call: HostBridgeCall
  hosts: readonly HostStatus[]
  openHostIds: ReadonlySet<string>
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
  /** Optional desktop-only hook routing `computer_screen_*` to local `RemoteDesktopHostService`. */
  remoteDesktopAgentCall?: (
    call: Extract<HostBridgeCall, { kind: 'remote_desktop_agent_call' }>,
  ) => Promise<unknown>
  /** Optional desktop-only hook routing screen-vision control to local `RemoteDesktopHostService`. */
  remoteDesktopAgentControl?: (
    call: Extract<HostBridgeCall, { kind: 'remote_desktop_agent_control' }>,
  ) => Promise<unknown> | unknown
  /** Optional per-host discovery timeout override (ms) forwarded to `listBridgeTargets`. */
  perHostTimeoutMs?: number
  /** Transparently wakes a standby `on_demand` host and waits until its session port is open. */
  ensureHostOnline?: (hostId: string) => Promise<boolean>
}): Promise<HostBridgeAnswer> {
  const {
    call,
    hosts,
    openHostIds,
    callHost,
    remoteDesktopAgentCall,
    remoteDesktopAgentControl,
    perHostTimeoutMs,
    ensureHostOnline,
  } = params
  if (call.kind === 'list_targets') {
    if (call.hostsOnly) {
      const named = pairedHosts(hosts).map((host) => bareTarget(host, openHostIds.has(host.id)))
      return { ok: true, data: named }
    }
    const targets = await listBridgeTargets({ hosts, openHostIds, callHost, perHostTimeoutMs })
    return { ok: true, data: targets }
  }
  if (call.kind === 'wake_host') {
    const known = pairedHosts(hosts).find((host) => host.id === call.hostId)
    if (!known) {
      return { ok: false, code: 'not_found', message: `Unknown host "${call.hostId}".` }
    }
    let online = openHostIds.has(known.id)
    if (
      !online &&
      ensureHostOnline &&
      (isHostOnDemandStandby(known) || known.connection.state === 'connecting')
    ) {
      online = await ensureHostOnline(known.id)
    }
    if (!online) {
      return { ok: false, code: 'offline', message: `Host "${hostDisplayName(known)}" is offline.` }
    }
    const [refreshed] = await listBridgeTargets({
      hosts: [known],
      openHostIds: new Set([known.id]),
      callHost,
      perHostTimeoutMs,
    })
    return { ok: true, data: refreshed ?? bareTarget(known, true) }
  }
  if (call.kind === 'remote_desktop_agent_call') {
    if (!remoteDesktopAgentCall) {
      return {
        ok: false,
        code: 'failed',
        message: 'Remote Desktop screen automation is only available in the Kettu desktop app.',
      }
    }
    try {
      const data = await remoteDesktopAgentCall(call)
      return { ok: true, data }
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        message: formatPortErrorMessage(error),
      }
    }
  }
  if (call.kind === 'remote_desktop_agent_control') {
    if (!remoteDesktopAgentControl) {
      return { ok: true, data: { hold: null } }
    }
    try {
      const data = await remoteDesktopAgentControl(call)
      return { ok: true, data }
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        message: formatPortErrorMessage(error),
      }
    }
  }
  if (!openHostIds.has(call.hostId)) {
    const known = hosts.find((host) => host.id === call.hostId)
    let woke = false
    if (
      known &&
      ensureHostOnline &&
      (isHostOnDemandStandby(known) || known.connection.state === 'connecting')
    ) {
      woke = await ensureHostOnline(call.hostId)
    }
    if (!woke) {
      const label = known ? hostDisplayName(known) : call.hostId
      return {
        ok: false,
        code: 'offline',
        message: `Host "${label}" is offline.`,
        ...(call.kind === 'create_session' || call.kind === 'send_session'
          ? { data: { unsent: true } }
          : {}),
      }
    }
  }
  try {
    switch (call.kind) {
      case 'list_agents': {
        try {
          const catalog = (await callHost(call.hostId, 'sessions.toolCatalog', {
            ...(call.agentId ? { agentId: call.agentId } : {}),
            ...(call.limits ? { limits: true } : {}),
          })) as RemoteAgentCatalog
          return { ok: true, data: catalog }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          const statuses = (await callHost(call.hostId, 'agents.list', undefined)) as AgentStatus[]
          const agents = (Array.isArray(statuses) ? statuses : [])
            .filter((item) => !call.agentId || item.id === call.agentId)
            .flatMap((item) => {
              const status = bridgeAgentStatus(item)
              if (!status) return []
              return [
                {
                  id: item.id,
                  name: item.name,
                  harnessId: item.harnessId,
                  harnessName: item.harnessName,
                  status,
                  offersFullAccess: true,
                  models: null,
                  efforts: null,
                },
              ]
            })
          return { ok: true, data: { agents, roles: [] } satisfies RemoteAgentCatalog }
        }
      }
      case 'list_roles': {
        try {
          const { roles } = (await callHost(call.hostId, 'roles.list', undefined)) as {
            roles: KettuRole[]
          }
          return { ok: true, data: roles }
        } catch (error) {
          // Null tells an older host, which cannot answer, from one that has no roles.
          if (!isPortError(error) || error.code !== 'unknown_method') throw error
          return { ok: true, data: null }
        }
      }
      case 'list_sessions': {
        const list = (await callHost(
          call.hostId,
          'sessions.list',
          call.projectPath ? { projectPath: call.projectPath } : {},
        )) as SessionSummary[]
        return { ok: true, data: Array.isArray(list) ? list : [] }
      }
      case 'inspect_session': {
        try {
          const inspected = (await callHost(call.hostId, 'sessions.toolInspect', {
            sessionId: call.sessionId,
          })) as RemoteSessionInspect
          return { ok: true, data: inspected }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          const snap = (await callHost(call.hostId, 'sessions.snapshot', {
            sessionId: call.sessionId,
          })) as SessionSnapshot
          return { ok: true, data: inspectFromSnapshot(snap) }
        }
      }
      case 'record_step_paths':
      case 'check_step_paths': {
        try {
          const data =
            call.kind === 'record_step_paths'
              ? await callHost(call.hostId, 'sessions.recordStepPaths', {
                  sessionId: call.sessionId,
                })
              : await callHost(call.hostId, 'sessions.checkStepPaths', {
                  sessionId: call.sessionId,
                  allowedPaths: call.allowedPaths,
                })
          return { ok: true, data }
        } catch (error) {
          // Null tells an older host, which cannot answer, from a session that is gone.
          if (!isPortError(error) || error.code !== 'unknown_method') throw error
          return { ok: true, data: null }
        }
      }
      case 'read_history': {
        try {
          const res = (await callHost(call.hostId, 'sessions.toolHistory', {
            sessionId: call.sessionId,
          })) as { turns: RemoteHistoryTurn[] }
          return { ok: true, data: res.turns ?? [] }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          const snap = (await callHost(call.hostId, 'sessions.snapshot', {
            sessionId: call.sessionId,
          })) as SessionSnapshot
          return { ok: true, data: historyFromSnapshot(snap) }
        }
      }
      case 'remove_attachments':
        await Promise.allSettled(
          call.ids.map((id) => callHost(call.hostId, 'attachments.remove', { id })),
        )
        return { ok: true, data: null }
      case 'upload_attachment': {
        const { name, mimeType, dataBase64 } = call.source
        const buf = Buffer.from(dataBase64, 'base64')
        const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        const data = await callHost(call.hostId, 'attachments.add', {
          source: { name, mimeType, bytes },
          thumb: null,
        })
        return { ok: true, data }
      }
      case 'create_session': {
        const params = { ...call.params, requestId: call.requestId ?? randomUUID() }
        try {
          const created = (await callHost(call.hostId, 'sessions.create', params)) as SessionSummary
          return { ok: true, data: created }
        } catch (error) {
          let cause: unknown = error
          // Older hosts that reject `remoteStartedBy.tools` still run the step without it,
          // keeping `allowedPaths`, `permissionMode`, and `remoteStartedBy` intact.
          if (
            isPortError(cause) &&
            cause.code === 'invalid_params' &&
            params.remoteStartedBy?.tools !== undefined
          ) {
            const starterWithoutTools = { ...params.remoteStartedBy }
            delete starterWithoutTools.tools
            const withoutToolsParams = { ...params, remoteStartedBy: starterWithoutTools }
            try {
              const created = (await callHost(
                call.hostId,
                'sessions.create',
                withoutToolsParams,
              )) as SessionSummary
              return { ok: true, data: created }
            } catch (retryError) {
              cause = retryError
            }
          }
          // Retry without newer fields on older hosts that reject them, but never strip
          // `allowedPaths` or `permissionMode`, nor `from` where it says whose text it is or how
          // far it may go.
          if (
            isPortError(cause) &&
            cause.code === 'invalid_params' &&
            call.params.allowedPaths === undefined &&
            call.params.authorizedRoots === undefined &&
            !call.params.from?.outside &&
            !call.params.from?.bot &&
            (call.params.from !== undefined || call.params.remoteStartedBy !== undefined)
          ) {
            const legacyParams = { ...params }
            delete legacyParams.from
            delete legacyParams.remoteStartedBy
            const created = (await callHost(
              call.hostId,
              'sessions.create',
              legacyParams,
            )) as SessionSummary
            return { ok: true, data: created }
          }
          throw cause
        }
      }
      case 'send_session': {
        // One for every way it is tried, so the host runs it once.
        const requestId = call.requestId ?? randomUUID()
        if (call.from?.bot && !call.ownBotWork) {
          // An older host would take the message at the session's own mode, past the Bot's level.
          try {
            const delivery = (await callHost(call.hostId, 'sessions.botSend', {
              sessionId: call.sessionId,
              text: call.text,
              from: call.from,
              ...(call.now ? { now: true } : {}),
              requestId,
            })) as RemoteToolDelivery
            return { ok: true, data: delivery }
          } catch (error) {
            if (isPortError(error) && error.code === 'invalid_params' && call.now) {
              const delivery = (await callHost(call.hostId, 'sessions.botSend', {
                sessionId: call.sessionId,
                text: call.text,
                from: call.from,
                requestId,
              })) as RemoteToolDelivery
              return { ok: true, data: delivery }
            }
            if (isSessionMissing(error) || !isUnsupportedMethodError(error)) throw error
            return {
              ok: false,
              code: 'failed',
              message: botMessageNeedsUpdate(hosts, call.hostId),
            }
          }
        }
        try {
          const delivery = (await callHost(call.hostId, 'sessions.toolSend', {
            sessionId: call.sessionId,
            text: call.text,
            ...(call.from ? { from: call.from } : {}),
            ...(call.now ? { now: true } : {}),
            requestId,
          })) as RemoteToolDelivery
          return { ok: true, data: delivery }
        } catch (error) {
          if (isSessionMissing(error) || !isUnsupportedMethodError(error)) throw error
          if (call.from || typeof call.text !== 'string') {
            // The plain queue would take another session's text as the user's own.
            return {
              ok: false,
              code: 'failed',
              message: messageNeedsUpdate(hosts, call.hostId),
            }
          }
          await callHost(call.hostId, 'sessions.queue', {
            sessionId: call.sessionId,
            content: [{ type: 'text', text: call.text }],
            requestId,
          })
          return { ok: true, data: { delivered: 'queued' } satisfies RemoteToolDelivery }
        }
      }
      case 'stop_session': {
        try {
          const stopped = (await callHost(call.hostId, 'sessions.toolStop', {
            sessionId: call.sessionId,
            cascade: call.cascade,
          })) as RemoteToolStopResult
          return { ok: true, data: stopped }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          await callHost(call.hostId, 'sessions.cancel', { sessionId: call.sessionId })
          return {
            ok: true,
            data: {
              stoppedTurn: true,
              clearedQueue: 0,
              stoppedSubagents: [],
              stoppedSessions: [],
              stoppedTasks: [],
              alreadyIdle: false,
            } satisfies RemoteToolStopResult,
          }
        }
      }
      case 'archive_session': {
        try {
          await callHost(call.hostId, 'sessions.toolArchive', {
            sessionId: call.sessionId,
            subSessions: true,
          })
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          await callHost(call.hostId, 'sessions.archive', {
            sessionId: call.sessionId,
            subSessions: true,
          })
        }
        return { ok: true, data: null }
      }
      case 'unarchive_session': {
        let target: RemoteSessionSummary | undefined
        let lookupParent: (parentId: string) => Promise<RemoteSessionSummary | undefined>
        try {
          const inspected = (await callHost(call.hostId, 'sessions.toolInspect', {
            sessionId: call.sessionId,
          })) as RemoteSessionInspect
          target = inspected.summary
          lookupParent = async (parentId) => {
            try {
              const parent = (await callHost(call.hostId, 'sessions.toolInspect', {
                sessionId: parentId,
              })) as RemoteSessionInspect
              return parent.summary
            } catch (err) {
              if (isPortError(err) && err.code === 'not_found') return undefined
              throw err
            }
          }
        } catch (error) {
          if (isSessionMissing(error) || !isUnsupportedMethodError(error)) throw error
          const list = (await callHost(call.hostId, 'sessions.list', {})) as SessionSummary[]
          const byId = new Map((Array.isArray(list) ? list : []).map((item) => [item.id, item]))
          target = byId.get(call.sessionId)
          if (!target) {
            await callHost(call.hostId, 'sessions.unarchive', { sessionId: call.sessionId })
            return {
              ok: true,
              data: { unarchived: true } satisfies RemoteToolUnarchiveResult,
            }
          }
          lookupParent = async (parentId) => byId.get(parentId)
        }
        if (target.origin === 'subagent') {
          return { ok: false, code: 'not_found', message: `Session ${call.sessionId} not found.` }
        }
        if (target.origin === 'bot_main') {
          return {
            ok: false,
            code: 'failed',
            message: 'You cannot unarchive a Bot main conversation.',
          }
        }
        let effectivelyArchived = target.archivedAt !== null && target.archivedAt !== undefined
        if (!effectivelyArchived) {
          let cursor: RemoteSessionSummary | undefined = target
          const seen = new Set<string>([target.id])
          while (cursor?.parentId && !seen.has(cursor.parentId)) {
            seen.add(cursor.parentId)
            const parent = await lookupParent(cursor.parentId)
            if (!parent) break
            cursor = parent
            if (cursor.archivedAt !== null && cursor.archivedAt !== undefined) {
              effectivelyArchived = true
              if (cursor.origin === 'bot_main') {
                return {
                  ok: false,
                  code: 'failed',
                  message: 'You cannot unarchive a Bot main conversation.',
                }
              }
            }
          }
        }
        if (!effectivelyArchived) {
          return {
            ok: true,
            data: { unarchived: false } satisfies RemoteToolUnarchiveResult,
          }
        }
        await callHost(call.hostId, 'sessions.unarchive', {
          sessionId: call.sessionId,
        })
        return {
          ok: true,
          data: { unarchived: true } satisfies RemoteToolUnarchiveResult,
        }
      }
      case 'rename_session': {
        try {
          await callHost(call.hostId, 'sessions.toolRename', {
            sessionId: call.sessionId,
            title: call.title,
          })
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          await callHost(call.hostId, 'sessions.rename', {
            sessionId: call.sessionId,
            title: call.title,
          })
        }
        return { ok: true, data: null }
      }
      case 'set_session_visibility': {
        await callHost(call.hostId, 'sessions.setBotWorkVisibility', {
          sessionId: call.sessionId,
          visibility: call.visibility,
        })
        return { ok: true, data: null }
      }
      case 'mark_session_read': {
        try {
          const outcome = (await callHost(call.hostId, 'sessions.toolMarkRead', {
            sessionId: call.sessionId,
          })) as RemoteToolMarkReadResult
          return { ok: true, data: outcome }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          // 旧版目标机缺失 sessions.toolMarkRead 时，先查询摘要确认状态安全后再调用 sessions.markUnread。
          const list = (await callHost(call.hostId, 'sessions.list', {})) as SessionSummary[]
          const summary = (Array.isArray(list) ? list : []).find(
            (item) => item.id === call.sessionId && item.origin !== 'subagent',
          )
          if (!summary) {
            return { ok: false, code: 'not_found', message: `Session ${call.sessionId} not found.` }
          }
          if (summary.origin === 'bot_main') {
            return {
              ok: false,
              code: 'failed',
              message: 'You cannot mark a Bot main conversation as read.',
            }
          }
          if (
            summary.permissionCount > 0 ||
            summary.status === 'awaiting_permission' ||
            summary.attention === 'permission'
          ) {
            return {
              ok: false,
              code: 'conflict',
              message: `"${summary.title ?? call.sessionId}" is waiting for user input or permission and cannot be marked as read.`,
            }
          }
          if (summary.attention === 'error' || summary.status === 'failed') {
            return {
              ok: false,
              code: 'failed',
              message: `"${summary.title ?? call.sessionId}" has an error requiring user attention and cannot be marked as read.`,
            }
          }
          if (summary.attention !== 'unread') {
            return {
              ok: true,
              data: {
                cleared: false,
                attention: 'none',
                when: 'now',
              } satisfies RemoteToolMarkReadResult,
            }
          }
          await callHost(call.hostId, 'sessions.markUnread', {
            sessionId: call.sessionId,
            unread: false,
          })
          return {
            ok: true,
            data: {
              cleared: true,
              attention: 'none',
              when: 'now',
            } satisfies RemoteToolMarkReadResult,
          }
        }
      }
      case 'switch_session_agent': {
        try {
          const outcome = (await callHost(call.hostId, 'sessions.toolSwitchAgent', {
            sessionId: call.sessionId,
            agentId: call.agentId,
            ...(call.options !== undefined ? { options: call.options } : {}),
            ...(call.mode !== undefined ? { mode: call.mode } : {}),
            ...(call.maxRank !== undefined ? { maxRank: call.maxRank } : {}),
            ...(call.summarize === true ? { summarize: true } : {}),
            ...(call.text !== undefined ? { text: call.text } : {}),
            ...(call.from !== undefined ? { from: call.from } : {}),
            ...(call.botUserSession === true ? { botUserSession: true } : {}),
          })) as RemoteToolSwitchAgentResult
          return { ok: true, data: outcome }
        } catch (error) {
          if (isSessionMissing(error) || !isUnsupportedMethodError(error)) throw error
          return {
            ok: false,
            code: 'failed',
            message:
              'That computer runs a Kettu too old to switch a session agent in place via session tools; update Kettu there first.',
          }
        }
      }
      case 'computer_call': {
        try {
          const result = await callHost(call.hostId, 'computer.remoteCall', {
            caller: call.caller,
            tool: call.tool,
            input: call.input,
          })
          return { ok: true, data: result }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          const known = hosts.find((host) => host.id === call.hostId)
          const label = known ? hostDisplayName(known) : call.hostId
          return {
            ok: false,
            code: 'failed',
            message: `Computer “${label}” needs a newer version of Kettu to support remote Agent computer use.`,
          }
        }
      }
      case 'computer_control': {
        try {
          const result = await callHost(call.hostId, 'computer.remoteControl', {
            sourceSessionId: call.sourceSessionId,
            action: call.action,
          })
          return { ok: true, data: result }
        } catch (error) {
          if (!isUnsupportedMethodError(error)) throw error
          return { ok: true, data: { hold: null } }
        }
      }
    }
  } catch (error) {
    const message = formatPortErrorMessage(error)
    const remoteMeta = isPortError(error)
      ? {
          remoteCode: error.code,
          ...(error.data !== undefined ? { data: error.data } : {}),
        }
      : {}
    if (isPortError(error) && error.code === 'not_found') {
      return { ok: false, code: 'not_found', message, ...remoteMeta }
    }
    if (isPortError(error) && (error.code === 'conflict' || error.code === 'busy')) {
      return { ok: false, code: 'conflict', message, ...remoteMeta }
    }
    if (isPortError(error) && error.code === 'invalid_params') {
      if (call.kind === 'send_session' && Array.isArray(call.text)) {
        return {
          ok: false,
          code: 'invalid',
          message: `${ATTACHMENT_UPDATE_HINT} ${message}`,
          ...remoteMeta,
        }
      }
      return { ok: false, code: 'invalid', message, ...remoteMeta }
    }
    return {
      ok: false,
      code: isOfflineError(error) ? 'offline' : 'failed',
      message,
      ...remoteMeta,
    }
  }
}
