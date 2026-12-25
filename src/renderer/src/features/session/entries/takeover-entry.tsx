import { memo, useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  ArrowRight01Icon,
  TextCheckIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Marker, MarkerContent, MarkerIcon } from '@renderer/components/ui/marker'
import { cn } from '@renderer/lib/utils'
import { hostOfPath } from '@renderer/lib/host-paths'
import { AGENT_NAMES, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { harnessOf } from '@shared/thread'
import { useEntry, useEntryAnimation } from '../use-thread'
import { PANEL } from './helpers'
import type { EntryProps } from './basic'

/**
 * Where another agent took the session over: a quiet line across the thread that opens on what it
 * was given of the conversation before it, once its first turn went.
 */
export const TakeoverEntry = memo(function TakeoverEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'takeover')
  const animation = useEntryAnimation(sessionId, entryId)
  const hostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const name = useAgentsStore((s) =>
    entry
      ? (agentsOn(s, hostId).byId[entry.agentId]?.name ?? AGENT_NAMES[harnessOf(entry.agentId)])
      : '',
  )
  const [open, setOpen] = useState(false)
  if (!entry) return null
  const took = entry.roleTitle
    ? entry.turns > 0
      ? t('takeover.roleCarried', { agent: name, role: entry.roleTitle, count: entry.turns })
      : t('takeover.roleTitle', { agent: name, role: entry.roleTitle })
    : entry.clearedRoleTitle
      ? entry.turns > 0
        ? t('takeover.roleClearedCarried', {
            agent: name,
            role: entry.clearedRoleTitle,
            count: entry.turns,
          })
        : t('takeover.roleClearedTitle', { agent: name, role: entry.clearedRoleTitle })
      : entry.turns > 0
        ? t('takeover.carried', { agent: name, count: entry.turns })
        : t('takeover.title', { agent: name })
  const text =
    entry.provider === undefined
      ? took
      : `${took} \u00b7 ${entry.provider ?? t('takeover.ownSignIn')}`
  const icon = (
    <HugeiconsIcon
      icon={ArrowDataTransferHorizontalIcon}
      strokeWidth={1.9}
      aria-hidden
      className="size-3.5"
    />
  )
  if (!entry.carried) {
    return (
      <Marker variant="separator" className={cn('text-xs', animation)}>
        <MarkerIcon className="size-3.5">{icon}</MarkerIcon>
        <MarkerContent>{text}</MarkerContent>
      </Marker>
    )
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={animation}>
      <Marker
        variant="separator"
        className="text-xs"
        render={<CollapsibleTrigger className="group/takeover outline-none" />}
      >
        <MarkerIcon className="size-3.5">{icon}</MarkerIcon>
        <MarkerContent className="inline-flex items-center gap-1 group-hover/takeover:text-foreground">
          <span className="min-w-0">{text}</span>
          <HugeiconsIcon
            icon={ArrowRight01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3 shrink-0 transition-transform duration-(--duration-fast) group-data-panel-open/takeover:rotate-90"
          />
        </MarkerContent>
      </Marker>
      <CollapsibleContent className={PANEL}>
        <div className="mt-2 rounded-xl bg-card px-3.5 py-2.5 shadow-card" data-selectable="">
          <p className="mb-1.5 text-xs text-tertiary">
            {entry.omitted > 0
              ? t('takeover.omitted', { count: entry.omitted })
              : t('takeover.whole')}
          </p>
          {entry.summarize && (
            <p className="mb-1.5 flex items-center gap-1.5 text-xs text-tertiary">
              <HugeiconsIcon
                icon={TextCheckIcon}
                strokeWidth={1.9}
                aria-hidden
                className="size-3.5 shrink-0"
              />
              {t('takeover.summarize')}
            </p>
          )}
          <pre className="max-h-80 overflow-auto font-sans text-xs/5 whitespace-pre-wrap text-muted-foreground">
            {entry.carried}
          </pre>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
})
