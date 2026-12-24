import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { isWeb } from '@renderer/lib/platform'
import { useOtherHosts } from '@renderer/stores/hosts'
import { useHostInfo } from './host-info'

/** The host on the tray, shown and not chosen. */
export function HostChip({ hostId }: { hostId: string | null }) {
  const host = useHostInfo(hostId)
  // Among several in a browser, the page's own is one more to tell apart.
  const several = useOtherHosts().length > 0
  const named = hostId !== null || (isWeb && several)
  if (!host.name) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="ui-as-tray-link kettu-tray-link--host"
            data-static=""
            data-remote={named ? '' : undefined}
          />
        }
      >
        <HostIcon platform={host.platform} className="size-3.5" />
        <span className="kettu-tray-link__text">{host.name}</span>
      </TooltipTrigger>
      <TooltipContent>{host.name}</TooltipContent>
    </Tooltip>
  )
}
