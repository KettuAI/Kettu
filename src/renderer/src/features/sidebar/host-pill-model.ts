// 侧边栏跨主机列表（Pinned / Needs you / Activity）的主机标展示与悬停卡归属解析纯逻辑。

export interface RemoteHostPillData {
  name: string
  platform: string
  away: boolean
}

export interface SessionCardAttribution {
  hostName: string
  platform: string
  projectName: string | null
}

/**
 * 仅当当前视图同时展示两台及以上主机（如「所有电脑」）时，跨主机列表才需要标注归属主机；
 * 单机或已筛选为单台电脑时，整栏已归属同一主机，隐藏冗余主机标。
 */
export function showsHostAcrossHosts(
  hosts: readonly (string | null)[] | null | undefined,
): boolean {
  return Boolean(hosts && hosts.length > 1)
}

/**
 * 解析侧边栏行尾（置顶项目 / 置顶会话 / 置顶任务 / Needs you）的远端主机轻胶囊数据：
 * - 单主机视图（`showHost === false`）不展示；
 * - 本机会话/项目（`hostId === null`）免标以消除刷屏噪音；
 * - 仅远端主机返回其机器名、操作系统平台与离线态，供行尾渲染轻量 OS 图标胶囊。
 */
export function resolveRemoteHostPill({
  showHost,
  hostId,
  remoteHost,
  away = false,
}: {
  showHost: boolean
  hostId: string | null
  remoteHost: { name: string; platform: string } | null
  away?: boolean
}): RemoteHostPillData | null {
  if (!showHost || hostId === null) return null
  const name = remoteHost?.name.trim()
  if (!name) return null
  return {
    name,
    platform: remoteHost?.platform || 'linux',
    away,
  }
}

/**
 * 解析 SessionCard 悬停预览卡的「主机 + 项目」归属行：
 * - 本机会话使用真实本机名（与底栏一致）及本机操作系统平台；
 * - 远端会话使用远端显示名与远端平台，未知主机回退至本地化未知文案；
 * - 所属项目优先使用项目显示名，无项目会话回退至「无项目」文案。
 */
export function resolveSessionCardAttribution({
  hostId,
  localHostName,
  localPlatform,
  remoteHost,
  unknownHostLabel,
  projectName,
  scratch,
  noProjectLabel,
}: {
  hostId: string | null
  localHostName: string
  localPlatform: string
  remoteHost: { name: string; platform: string } | null
  unknownHostLabel: string
  projectName: string | null | undefined
  scratch: boolean
  noProjectLabel: string
}): SessionCardAttribution {
  const hostName = hostId === null ? localHostName : remoteHost?.name.trim() || unknownHostLabel
  const platform = hostId === null ? localPlatform : remoteHost?.platform || 'linux'
  const trimmedProject = projectName?.trim()
  const resolvedProject = trimmedProject ? trimmedProject : scratch ? noProjectLabel : null
  return {
    hostName,
    platform,
    projectName: resolvedProject,
  }
}
