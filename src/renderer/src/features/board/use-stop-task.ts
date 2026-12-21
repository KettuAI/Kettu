import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage, host } from '@renderer/lib/host'

export interface StopTaskState {
  readonly stopping: boolean
  readonly requested: boolean
  readonly error: string | null
}

const IDLE_STOP_TASK_STATE: StopTaskState = Object.freeze({
  stopping: false,
  requested: false,
  error: null,
})

interface StopAgentState {
  readonly stopping: boolean
  readonly error: string | null
}

const IDLE_STOP_AGENT_STATE: StopAgentState = Object.freeze({
  stopping: false,
  error: null,
})

/** Collision-free map key scoping background-task stop state to `(sessionId, taskId)`. */
export function stopTaskKey(sessionId: string, taskId: string): string | null {
  if (!sessionId || !taskId) return null
  return `${sessionId.length}:${sessionId}:${taskId}`
}

/** 停止单个后台任务（或发送取消指令）；按 `(sessionId, taskId)` 隔离进行态、已请求态与错误提示。 */
export function useStopTask(sessionId: string, taskId: string) {
  const [statesByKey, setStatesByKey] = useState<Record<string, StopTaskState>>({})
  const mountedRef = useRef(true)
  const inFlightByKeyRef = useRef<Map<string, number>>(new Map())
  const latestReqByKeyRef = useRef<Map<string, number>>(new Map())
  const seqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    const inFlight = inFlightByKeyRef.current
    const latestReq = latestReqByKeyRef.current
    return () => {
      mountedRef.current = false
      inFlight.clear()
      latestReq.clear()
    }
  }, [])

  const activeKey = stopTaskKey(sessionId, taskId)
  const activeState =
    activeKey !== null ? (statesByKey[activeKey] ?? IDLE_STOP_TASK_STATE) : IDLE_STOP_TASK_STATE

  const stop = useCallback(() => {
    const targetKey = stopTaskKey(sessionId, taskId)
    if (targetKey === null || inFlightByKeyRef.current.has(targetKey)) return

    const targetSessionId = sessionId
    const targetTaskId = taskId
    const requestId = ++seqRef.current
    inFlightByKeyRef.current.set(targetKey, requestId)
    latestReqByKeyRef.current.set(targetKey, requestId)

    setStatesByKey((prev) => {
      const cur = prev[targetKey] ?? IDLE_STOP_TASK_STATE
      return {
        ...prev,
        [targetKey]: {
          stopping: true,
          requested: cur.requested,
          error: null,
        },
      }
    })

    host('sessions.stopTask', { sessionId: targetSessionId, taskId: targetTaskId })
      .then(() => {
        if (inFlightByKeyRef.current.get(targetKey) === requestId) {
          inFlightByKeyRef.current.delete(targetKey)
        }
        if (!mountedRef.current || latestReqByKeyRef.current.get(targetKey) !== requestId) return
        setStatesByKey((prev) => ({
          ...prev,
          [targetKey]: {
            stopping: false,
            requested: true,
            error: null,
          },
        }))
      })
      .catch((reason: unknown) => {
        if (inFlightByKeyRef.current.get(targetKey) === requestId) {
          inFlightByKeyRef.current.delete(targetKey)
        }
        if (!mountedRef.current || latestReqByKeyRef.current.get(targetKey) !== requestId) return
        const msg = errorMessage(reason)
        setStatesByKey((prev) => ({
          ...prev,
          [targetKey]: {
            stopping: false,
            requested: false,
            error: msg,
          },
        }))
      })
  }, [sessionId, taskId])

  return {
    stop,
    stopping: activeState.stopping,
    requested: activeState.requested,
    error: activeState.error,
  }
}

/** 停止单个正在运行的子智能体或子会话；复用主机的 `sessions.cancel` 接口，并按 `agentSessionId` 隔离状态。 */
export function useStopAgent(agentSessionId: string) {
  const [statesById, setStatesById] = useState<Record<string, StopAgentState>>({})
  const mountedRef = useRef(true)
  const inFlightByIdRef = useRef<Map<string, number>>(new Map())
  const latestReqByIdRef = useRef<Map<string, number>>(new Map())
  const seqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    const inFlight = inFlightByIdRef.current
    const latestReq = latestReqByIdRef.current
    return () => {
      mountedRef.current = false
      inFlight.clear()
      latestReq.clear()
    }
  }, [])

  const activeState = agentSessionId
    ? (statesById[agentSessionId] ?? IDLE_STOP_AGENT_STATE)
    : IDLE_STOP_AGENT_STATE

  const stop = useCallback(() => {
    if (!agentSessionId || inFlightByIdRef.current.has(agentSessionId)) return

    const targetSessionId = agentSessionId
    const requestId = ++seqRef.current
    inFlightByIdRef.current.set(targetSessionId, requestId)
    latestReqByIdRef.current.set(targetSessionId, requestId)

    setStatesById((prev) => ({
      ...prev,
      [targetSessionId]: {
        stopping: true,
        error: null,
      },
    }))

    host('sessions.cancel', { sessionId: targetSessionId })
      .then(() => {
        if (inFlightByIdRef.current.get(targetSessionId) === requestId) {
          inFlightByIdRef.current.delete(targetSessionId)
        }
        if (!mountedRef.current || latestReqByIdRef.current.get(targetSessionId) !== requestId) {
          return
        }
        setStatesById((prev) => ({
          ...prev,
          [targetSessionId]: {
            stopping: false,
            error: null,
          },
        }))
      })
      .catch((reason: unknown) => {
        if (inFlightByIdRef.current.get(targetSessionId) === requestId) {
          inFlightByIdRef.current.delete(targetSessionId)
        }
        if (!mountedRef.current || latestReqByIdRef.current.get(targetSessionId) !== requestId) {
          return
        }
        const msg = errorMessage(reason)
        setStatesById((prev) => ({
          ...prev,
          [targetSessionId]: {
            stopping: false,
            error: msg,
          },
        }))
      })
  }, [agentSessionId])

  return {
    stop,
    stopping: activeState.stopping,
    error: activeState.error,
  }
}
