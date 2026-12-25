// The lines a plugin is told in, on its page and on the dialogs that ask about it: what it adds,
// what it may do, and the program it brings. What asks for much is marked, never folded away.

import type { ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { DialogPart } from './market-dialog'
import { Shelf, Tray, TrayLine } from './market-ui'
import type { PermissionRow } from './plugin-model'
import type { CanLine } from './plugin-can'
import type { ProgramRow } from './plugin-program-rows'
import './market-item-looks.css'
import { permissionIcon } from './plugin-permission-icon'

export type LineRisk = 'high' | 'caution'

/** Says that a line asks for much. */
export function RiskTag({ risk }: { risk: LineRisk }) {
  const { t } = useTranslation('marketplace')
  return (
    <i className="mkt-risk" data-risk={risk}>
      {t(risk === 'high' ? 'plugin.risk.high' : 'plugin.risk.caution')}
    </i>
  )
}

/** One line of a tray: its glyph, what it is and a sentence under it. */
export function Line({
  icon,
  title,
  note,
  risk,
  tag,
  end,
}: {
  icon: IconSvgElement
  title: ReactNode
  note?: ReactNode
  /** Colors the glyph; `tag` says it in words. */
  risk?: LineRisk
  tag?: ReactNode
  end?: ReactNode
}) {
  return (
    <TrayLine
      icon={icon}
      data-risk={risk}
      title={
        tag ? (
          <>
            {title}
            {tag}
          </>
        ) : (
          title
        )
      }
      line={note}
    >
      {end && <span>{end}</span>}
    </TrayLine>
  )
}

/** A named tray of lines in a dialog. */
export function Group({ heading, children }: { heading: ReactNode; children: ReactNode }) {
  return (
    <DialogPart label={heading}>
      <Tray>{children}</Tray>
    </DialogPart>
  )
}

/** A named tray of lines on a page. */
export function LinesShelf({
  title,
  note,
  end,
  id,
  children,
}: {
  title: ReactNode
  note?: ReactNode
  end?: ReactNode
  id?: string
  children: ReactNode
}) {
  return (
    <Shelf title={title} note={note} end={end} id={id}>
      <Tray>{children}</Tray>
    </Shelf>
  )
}

/** What a plugin can do, a line each. */
export function CanLines({ lines }: { lines: readonly CanLine[] }) {
  return lines.map((line) => (
    <Line
      key={line.key}
      icon={line.icon}
      title={line.title}
      note={line.line}
      risk={line.risk}
      tag={line.risk && <RiskTag risk={line.risk} />}
    />
  ))
}

/** A permission as it is asked for. */
export function PermissionLine({ row }: { row: PermissionRow }) {
  const { t } = useTranslation('marketplace')
  const risk = row.risk === 'normal' ? undefined : row.risk
  return (
    <Line
      icon={permissionIcon(row)}
      risk={risk}
      tag={risk && <RiskTag risk={risk} />}
      title={
        row.domain
          ? t('installSheet.plugin.connectDomainTitle', { domain: row.domain })
          : t(row.nameKey as 'plugin.permission.tools.name')
      }
      note={
        row.domain
          ? t('installSheet.plugin.connectDomainDetail')
          : t(row.descriptionKey as 'plugin.permission.tools.description')
      }
    />
  )
}

/** What is told of a plugin's own program; one built where its author could change it is marked. */
export function ProgramLine({ row }: { row: ProgramRow }) {
  return (
    <Line
      icon={row.icon}
      title={row.title}
      note={row.note}
      end={row.end}
      risk={row.caution ? 'caution' : undefined}
      tag={row.caution && <RiskTag risk="caution" />}
    />
  )
}
