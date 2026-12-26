// What an MCP server runs or connects to, as a dialog shows it before it does either, and the frame
// of the dialogs that ask about one.

import type { ReactNode } from 'react'
import { ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatMcpCommand } from '@shared/mcp-command'
import type { McpSpec } from '@shared/marketplace'
import { GlyphTile, MarketDialog, MarketDialogHead } from './market-dialog'
import { homeShort } from './model'

/** Its command or address, with every value that goes along, and none that is a secret. */
export function McpRunPreview({
  spec,
  label,
  project,
}: {
  spec: McpSpec
  /** What the command or address is shown for; its name by itself when absent. */
  label?: ReactNode
  /** The folder it starts in, for a server of one project. */
  project?: string
}) {
  const { t } = useTranslation('marketplace')
  const local = spec.type === 'stdio'
  const values = local ? spec.env : spec.headers
  return (
    <div>
      <div className="mkt-box__label">{label ?? t(local ? 'mcp.command' : 'mcp.address')}</div>
      <pre className="mkt-code" data-selectable="">
        {local ? formatMcpCommand(spec.command, spec.args) : spec.url}
        {values.map((item) => (
          <span key={item.name} className="mkt-code__v">
            {item.name}
            {local ? '=' : ': '}
            {'input' in item ? '••••••' : item.value}
          </span>
        ))}
      </pre>
      {local && project && (
        <p className="mkt-in-said">{t('mcp.runsIn', { folder: homeShort(project) })}</p>
      )}
    </div>
  )
}

export function McpConfirmation({
  open,
  onOpenChange,
  title,
  line,
  tile,
  children,
}: {
  open: boolean
  onOpenChange(open: boolean): void
  title: string
  line?: ReactNode
  /** The server's own tile, where the dialog is about one. */
  tile?: ReactNode
  children: ReactNode
}) {
  return (
    <MarketDialog surface="install" open={open} onOpenChange={onOpenChange}>
      <MarketDialogHead
        tile={tile ?? <GlyphTile icon={ComputerTerminal01Icon} />}
        title={title}
        line={line}
      />
      {children}
    </MarketDialog>
  )
}
