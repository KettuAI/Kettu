import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import type { HastNode } from './table-columns'
import { PinButton } from './table-pin'

type TableElementProps = {
  children?: ReactNode
  node?: HastNode
  'data-streamdown'?: string
}

type TableElement = ReactElement<TableElementProps>

function isTableElement(child: unknown): child is TableElement {
  return isValidElement<TableElementProps>(child)
}

function elementTag(el: TableElement): string | null {
  if (typeof el.type === 'string') return el.type.toLowerCase()
  const hastTag = el.props.node?.tagName
  if (typeof hastTag === 'string') return hastTag.toLowerCase()
  const sd = el.props['data-streamdown']
  if (sd === 'table-header') return 'thead'
  if (sd === 'table-body') return 'tbody'
  if (sd === 'table-row') return 'tr'
  if (sd === 'table-header-cell') return 'th'
  if (sd === 'table-cell') return 'td'
  return null
}

function childElements(node: ReactNode, expectedTag: string): TableElement[] {
  const out: TableElement[] = []
  for (const child of Children.toArray(node)) {
    if (isTableElement(child) && elementTag(child) === expectedTag) out.push(child)
  }
  return out
}

export function decomposeTableChildren(children: ReactNode): {
  headerCells: TableElement[]
  bodyRows: { cells: TableElement[] }[]
} | null {
  const sections = Children.toArray(children).filter(isTableElement)
  const thead = sections.find((el) => elementTag(el) === 'thead')
  const tbodies = sections.filter((el) => elementTag(el) === 'tbody')
  if (!thead || tbodies.length === 0) return null
  const headerRow = childElements(thead.props.children, 'tr')[0]
  if (!headerRow) return null
  const headerCells = childElements(headerRow.props.children, 'th')
  if (headerCells.length === 0) return null
  const bodyRows = tbodies.flatMap((tbody) =>
    childElements(tbody.props.children, 'tr').map((rowEl) => ({
      cells: childElements(rowEl.props.children, 'td'),
    })),
  )
  return { headerCells, bodyRows }
}

/**
 * Puts a pin beside each column's name and leaves the rest of what Streamdown drew as it is. The
 * pins draw nothing until the table slides: Streamdown's cells do not render again for new children.
 */
export function withPins(children: ReactNode): ReactNode {
  return Children.map(children, (section) => {
    if (!isTableElement(section) || elementTag(section) !== 'thead') return section
    const row = childElements(section.props.children, 'tr')[0]
    if (!row) return section
    const names = childElements(row.props.children, 'th')
    return cloneElement(
      section,
      {},
      cloneElement(
        row,
        {},
        names.map((name, column) =>
          cloneElement(
            name,
            { key: name.key ?? column },
            name.props.children,
            <PinButton column={column} />,
          ),
        ),
      ),
    )
  })
}
