import { memo } from 'react'
import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { Marker, MarkerContent, MarkerIcon } from '@renderer/components/ui/marker'
import { APPROVES_ROW } from '@renderer/features/marketplace/plugin-model'
import { cn } from '@renderer/lib/utils'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'
import { PluginNameLink } from './plugin-marks'

/** A quiet line across the thread where a plugin approved a request; its name leads to the switch. */
export const PluginApprovalEntry = memo(function PluginApprovalEntry({
  sessionId,
  entryId,
}: EntryProps) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'plugin_approval')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return (
    <Marker variant="separator" className={cn('text-xs text-tertiary', animation)}>
      <MarkerIcon className="size-3.5">
        <HugeiconsIcon
          icon={CheckmarkCircle02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5"
        />
      </MarkerIcon>
      <MarkerContent data-selectable="">
        <Trans
          t={t}
          i18nKey="pluginApproval.text"
          values={{ plugin: entry.plugin, request: entry.request }}
          components={{
            plugin: (
              <PluginNameLink
                sessionId={sessionId}
                pluginId={entry.pluginId}
                row={APPROVES_ROW}
                className="inline rounded-sm font-medium outline-none hover:underline focus-visible:focus-ring"
              />
            ),
            b: <b className="font-medium" dir="auto" />,
          }}
        />
      </MarkerContent>
    </Marker>
  )
})
