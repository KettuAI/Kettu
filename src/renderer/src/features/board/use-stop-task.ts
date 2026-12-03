import { useState } from 'react'
import { errorMessage, host } from '@renderer/lib/host'

/** 停止单个后台任务（或发送取消指令）；`error` 记录最近一次失败原因。 */
export function useStopTask(sessionId: string, taskId: string) {
  const [stopping, setStopping] = useState(false)
  const [requested, setRequested] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stop = () => {
    setStopping(true)
    setError(null)
    host('sessions.stopTask', { sessionId, taskId })
      .then(() => setRequested(true))
      .catch((reason: unknown) => {
        setRequested(false)
        setError(errorMessage(reason))
      })
      .finally(() => setStopping(false))
  }
  return { stop, stopping, requested, error }
}

/** 停止单个正在运行的子智能体或子会话；复用主机的 `sessions.cancel` 接口。 */
export function useStopAgent(agentSessionId: string) {
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stop = () => {
    setStopping(true)
    setError(null)
    host('sessions.cancel', { sessionId: agentSessionId })
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setStopping(false))
  }
  return { stop, stopping, error }
}
