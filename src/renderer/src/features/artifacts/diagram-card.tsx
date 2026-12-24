import { useMemo, useState, type ReactNode } from 'react'
import {
  CircleIcon,
  DatabaseIcon,
  DiamondIcon,
  Layout2RowIcon,
  PlusSignIcon,
  RectangularIcon,
  Search01Icon,
  StickyNote02Icon,
  TextIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { nodeKey } from '@shared/artifact-change-walk'
import { nodeName } from '@shared/diagram/drawing'
import type { Diagram, DiagramNode, NodeShape } from '@shared/diagram/format'
import { TreeView, type TreeNode } from '@renderer/components/affect/tree-view'
import { setViewerState, useViewerState } from '@renderer/stores/artifact-viewer'
import { ContentsFilter, ContentsFoot } from './contents-parts'
import { RowMarks } from './row-marks'
import { useTreeGlide } from './tree-glide'
import { ViewerSlot } from './viewer-shell'
import { useShell } from './viewer-shell-context'
import { NoneHere } from './viewer-states'

const ICONS: Record<NodeShape, IconSvgElement> = {
  step: RectangularIcon,
  decision: DiamondIcon,
  'start-end': CircleIcon,
  data: DatabaseIcon,
  text: TextIcon,
  note: StickyNote02Icon,
  lane: Layout2RowIcon,
}

/**
 * The left card of a diagram: its pages and their nodes as one tree, found by their words and
 * narrowed to the changed ones or those with comments. A page's row shows it, a node's goes to it.
 */
export function DiagramCard({
  artifactId,
  diagram,
  page,
  node,
  changed,
  marking,
  comments,
  writing,
  onPage,
  onNode,
  onAddPage,
}: {
  artifactId: string
  diagram: Diagram
  page: string
  node: string | null
  /** By `nodeKey`: the version that changed the node, and how many open threads it has. */
  changed: ReadonlyMap<string, number>
  /** Whether the changes are marked: until the user has seen them, and while the history is open. */
  marking: boolean
  comments: ReadonlyMap<string, number>
  /** Map of held/writing `nodeKey` -> agent mark shown beside those rows. */
  writing: ReadonlyMap<string, ReactNode> | null
  onPage: (id: string) => void
  onNode: (page: string, id: string) => void
  onAddPage?: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const left = useShell().leftCard
  const filter = useViewerState(artifactId, (s) => s.pagesFilter)
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState<string[]>(() => [page])
  const [lastPage, setLastPage] = useState(page)
  if (lastPage !== page) {
    setLastPage(page)
    if (!expanded.includes(page)) setExpanded([...expanded, page])
  }
  const needle = query.trim().toLocaleLowerCase()
  const narrowed = needle !== '' || filter !== 'all'
  const [, attachTree] = useTreeGlide()

  const items = useMemo<TreeNode[]>(() => {
    return diagram.pages.flatMap((each, i) => {
      const keep = (n: DiagramNode) => {
        const key = nodeKey(each.id, n.id)
        return (
          (filter === 'all' || (filter === 'changed' ? changed.has(key) : comments.has(key))) &&
          (needle === '' || nodeName(n).toLocaleLowerCase().includes(needle))
        )
      }
      const shown = each.nodes.filter(keep)
      if (narrowed && shown.length === 0) return []
      const keys = each.nodes.map((n) => nodeKey(each.id, n.id))
      const whole = keys.length > 0 && keys.every((key) => changed.has(key))
      const folded = !narrowed && !expanded.includes(each.id)
      const pageWriter =
        writing && keys.length > 0
          ? (keys.map((key) => writing.get(key)).find((m) => m !== undefined) ?? null)
          : null
      return [
        {
          id: each.id,
          label: each.name,
          icon: <span className="k-pages__idx">{i + 1}</span>,
          // A page all of whose nodes changed says so itself; folded, it speaks for any of them.
          meta: (
            <RowMarks
              writer={pageWriter}
              comments={comments.get(each.id)}
              changed={
                marking && (whole || (folded && keys.some((key) => changed.has(key))))
                  ? t('pages.changed')
                  : null
              }
              count={each.nodes.length}
            />
          ),
          children: shown.map((n) => {
            const key = nodeKey(each.id, n.id)
            const version = changed.get(key)
            return {
              id: key,
              label: nodeName(n) || n.id,
              icon: <HugeiconsIcon icon={ICONS[n.shape]} size={16} strokeWidth={1.9} />,
              meta: (
                <RowMarks
                  writer={writing?.get(key) ?? null}
                  comments={comments.get(key)}
                  changed={
                    marking && version !== undefined && !whole
                      ? t('pages.version', { version })
                      : null
                  }
                  count={null}
                />
              ),
            }
          }),
        },
      ]
    })
  }, [diagram, changed, marking, comments, writing, filter, needle, narrowed, expanded, t])

  const count = (keys: Iterable<string>) => {
    const has = new Set(keys)
    return diagram.pages
      .flatMap((each) => each.nodes.map((n) => nodeKey(each.id, n.id)))
      .filter((key) => has.has(key)).length
  }
  return (
    <>
      <ViewerSlot slot="leftHead">
        {onAddPage && (
          <button
            type="button"
            className="avs-card__close"
            aria-label={t('diagram.edit.addPage')}
            title={t('diagram.edit.addPage')}
            onClick={onAddPage}
          >
            <HugeiconsIcon icon={PlusSignIcon} size={16} strokeWidth={1.9} />
          </button>
        )}
        <button
          type="button"
          className="avs-card__close"
          aria-label={t('diagram.search')}
          title={t('diagram.search')}
          aria-pressed={searching}
          onClick={() => {
            setSearching((on) => !on)
            setQuery('')
          }}
        >
          <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={1.9} />
        </button>
      </ViewerSlot>
      <div className="k-pages">
        {searching && (
          <input
            autoFocus
            type="search"
            value={query}
            placeholder={t('diagram.find')}
            aria-label={t('diagram.search')}
            className="k-pages__find"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key !== 'Escape') return
              event.stopPropagation()
              setSearching(false)
              setQuery('')
            }}
          />
        )}
        <ContentsFilter
          artifactId={artifactId}
          label={t('pages.filter')}
          changed={count(changed.keys())}
          comments={count(comments.keys())}
        />
        <div ref={attachTree} className="k-pages__tree">
          {narrowed && items.length === 0 ? (
            <NoneHere
              text={
                needle
                  ? t('diagram.noMatch', { query: query.trim() })
                  : filter === 'changed'
                    ? t('diagram.noChanged')
                    : t('diagram.noComments')
              }
              onShowAll={() => {
                setQuery('')
                setViewerState(artifactId, { pagesFilter: 'all' })
              }}
            />
          ) : (
            <TreeView
              items={items}
              expanded={narrowed ? items.map((item) => item.id) : expanded}
              onExpandedChange={narrowed ? undefined : setExpanded}
              selected={node === null ? page : nodeKey(page, node)}
              onSelect={(key) => {
                const [at, id] = key.split('/') as [string, string | undefined]
                if (id === undefined) onPage(at)
                else onNode(at, id)
                if (left?.popped) left.setShown(false)
              }}
              guides={false}
              emptyText={t('diagram.empty')}
              aria-label={t('diagram.contents')}
            />
          )}
        </div>
        <ContentsFoot />
      </div>
    </>
  )
}
