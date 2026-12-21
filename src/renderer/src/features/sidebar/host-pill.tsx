import { HostIcon } from '@renderer/features/settings/remote-parts'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { cn } from '@renderer/lib/utils'
import type { RemoteHostPillData } from './host-pill-model'

/**
 * 侧边栏跨主机列表行尾的远端主机轻胶囊（OS 图标 + 简短机器名）：
 * 本机项免标零噪音，仅远端主机项展示此胶囊以在多机混排中一眼区分来源电脑。
 */
export function RemoteHostPill({
  host,
  title,
  className,
}: {
  host: RemoteHostPillData
  title?: string
  className?: string
}) {
  const logo = systemLogoOf(host.platform)
  return (
    <span
      data-kettu-slot="row-badge"
      data-host-pill=""
      title={title ?? host.name}
      className={cn(
        'kettu-host-pill kettu-host-pill--remote',
        host.away && 'kettu-host-pill--away',
        className,
      )}
    >
      <span className="kettu-host-pill__icon" data-logo={logo ?? undefined} aria-hidden="true">
        <HostIcon platform={host.platform} className="size-[10.5px]" />
      </span>
      <span className="kettu-host-pill__name">{host.name}</span>
    </span>
  )
}
