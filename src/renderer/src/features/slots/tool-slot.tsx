// A call of a plugin's own tool as the plugin draws it, in the body of Kettu's row for the call. The
// row keeps the tool's name and how it went, and what the agent sent and got is one click away, so
// a card never stands in for what really ran.

import { useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginViewPlace } from '@shared/plugin-views'
import type { ToolEntry } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import type { PluginEntry } from './entry'
import { EntryOwner, SlotView } from './slot-view'

export function ToolCard({
  sessionId,
  entry,
  call,
  body,
}: {
  sessionId: string
  entry: PluginEntry
  call: ToolEntry
  /** The call as Kettu shows it; null when it holds nothing to show. */
  body: ReactNode
}) {
  const { t } = useTranslation('plugin-views')
  const [raw, setRaw] = useState(false)
  const { id } = entry
  const callId = call.id
  const place = useMemo<PluginViewPlace>(
    () => ({ sessionId, about: { kind: 'tool', entry: id, sessionId, callId } }),
    [sessionId, id, callId],
  )
  return (
    <div className="k-slot-tool">
      {raw && body ? body : <SlotView entry={entry} place={place} revision={call.status} />}
      <footer className="k-slot-tool__foot">
        <EntryOwner entry={entry} />
        {body && (
          <Button variant="quiet" size="xs" onClick={() => setRaw(!raw)}>
            {t(raw ? 'slots.showCard' : 'slots.showCall')}
          </Button>
        )}
      </footer>
    </div>
  )
}
