// 会话内活跃 SSH 端口转发隧道管理条的纯状态筛选、展示格式化与桌面/远端主机边界判断。

import type { SshPortForward } from '@shared/ssh-vault'

/** 从主机全部活跃隧道中筛选属于当前会话的隧道，按创建时间升序返回。 */
export function forwardsForSession(
  forwards: readonly SshPortForward[],
  sessionId: string,
): SshPortForward[] {
  return forwards
    .filter((item) => item.sessionId === sessionId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** 格式化远端回环目标展示文本（常规 127.0.0.1 省略主机前缀保持紧凑，IPv6 补齐方括号）。 */
export function formatForwardRemoteTarget(
  forward: Pick<SshPortForward, 'remoteHost' | 'remotePort'>,
): string {
  if (forward.remoteHost === '127.0.0.1') return `:${forward.remotePort}`
  if (forward.remoteHost === '::1') return `[::1]:${forward.remotePort}`
  return `${forward.remoteHost}:${forward.remotePort}`
}

/** 格式化完整映射提示文本（用于 title 与明细行）。 */
export function formatForwardMapping(
  forward: Pick<
    SshPortForward,
    'serverAlias' | 'remoteHost' | 'remotePort' | 'localHost' | 'localPort'
  >,
): string {
  const remote =
    forward.remoteHost === '::1'
      ? `[::1]:${forward.remotePort}`
      : `${forward.remoteHost}:${forward.remotePort}`
  return `${forward.serverAlias} ${remote} → ${forward.localHost}:${forward.localPort}`
}

/** 判断当前运行环境是否可直接通过内置浏览器打开该隧道的 127.0.0.1 预览地址。 */
export function canOpenForwardInBuiltInBrowser(hostId: string | null, web: boolean): boolean {
  return hostId === null && !web
}
