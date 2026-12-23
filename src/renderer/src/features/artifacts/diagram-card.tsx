import { useMemo, useState, type ReactNode } from 'react'
import {
  CircleIcon,
  Comment01Icon,
  DatabaseIcon,
  DiamondIcon,
  Layout2RowIcon,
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
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { TreeView, type TreeNode } from '@renderer/components/affect/tree-view'
import { setViewerState, useViewerState, type PagesFilter } from '@renderer/stores/artifact-viewer'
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
  comments,
  writing,
  onPage,
  onNode,
}: {
  artifactId: string
  diagram: Diagram
  page: string
  node: string | null
  /** By `nodeKey`: the version that changed the node, and how many open threads it has. */
  changed: ReadonlyMap<string, number>
  comments: ReadonlyMap<string, number>
  writing: { key: string; mark: ReactNode } | null
  onPage: (id: string) => void
  onNode: (page: string, id: string) => void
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
    const marks = (keys: string[], count: number | null) => {
      const version = Math.max(0, ...keys.map((key) => changed.get(key) ?? 0))
      const threads = keys.reduce((sum, key) => sum + (comments.get(key) ?? 0), 0)
      const writer = writing && keys.includes(writing.key) ? writing.mark : null
      if (!version && !threads && !writer && count === null) return undefined
      return (
        <span className="k-pages__marks">
          {writer && (
            <span className="k-pages__writer" title={t('viewer.writing.row')}>
              {writer}
            </span>
          )}
          {version > 0 && <span className="k-pages__dot" title={t('pages.version', { version })} />}
          {threads > 0 && (
            <span className="k-pages__cm">
              <HugeiconsIcon icon={Comment01Icon} size={12} strokeWidth={1.9} />
              {threads}
            </span>
          )}
          {count !== null && <span className="k-pages__meta">{count}</span>}
        </span>
      )
    }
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
      return [
        {
          id: each.id,
          label: each.name,
          icon: <span className="k-pages__idx">{i + 1}</span>,
          meta: marks(
            each.nodes.map((n) => nodeKey(each.id, n.id)),
            each.nodes.length,
          ),
          children: shown.map((n) => ({
            id: nodeKey(each.id, n.id),
            label: nodeName(n) || n.id,
            icon: <HugeiconsIcon icon={ICONS[n.shape]} size={16} strokeWidth={1.9} />,
            meta: marks([nodeKey(each.id, n.id)], null),
          })),
        },
      ]
    })
  }, [diagram, changed, comments, writing, filter, needle, narrowed, t])

  const count = (keys: Iterable<string>) => {
    const has = new Set(keys)
    return (
      diagram.pages
        .flatMap((each) => each.nodes.map((n) => nodeKey(each.id, n.id)))
        .filter((key) => has.has(key)).length || undefined
    )
  }
  return (
    <>
      <ViewerSlot slot="leftHead">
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
          <HugeiconsIcon icon={Search01Icon} size={14} strokeWidth={1.9} />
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
        <div className="k-pages__filter">
          <SegmentedControl<PagesFilter>
            variant="tray"
            size="sm"
            fullWidth
            aria-label={t('pages.filter')}
            value={filter}
            onChange={(next) => setViewerState(artifactId, { pagesFilter: next })}
            options={[
              { value: 'all', label: t('pages.all') },
              { value: 'changed', label: t('pages.changed'), count: count(changed.keys()) },
              { value: 'comments', label: t('pages.comments'), count: count(comments.keys()) },
            ]}
          />
        </div>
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
      </div>
    </>
  )
}
