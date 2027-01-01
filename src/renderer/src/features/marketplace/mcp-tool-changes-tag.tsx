import { useTranslation } from 'react-i18next'
import { changedCount, type McpToolChanges } from '@shared/mcp-insight'
import './mcp-tool-changes.css'

/** After a server's name: how many of its tools changed, and whether they are held back. */
export function McpToolChangesTag({ changes }: { changes: McpToolChanges }) {
  const { t } = useTranslation('marketplace')
  const count = changedCount(changes)
  return (
    <span className="k-mcp-held-tag">
      {t(changes.guard === 'hold' ? 'mcp.heldTag' : 'mcp.changedTag', { count })}
    </span>
  )
}
