// Unified collapsible Table of Contents (TOC) entry button and hierarchical H1-H6 tree panel,
// composed into both the right-side Markdown file preview and the document artifact viewer.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import {
  ArrowRight01Icon,
  Cancel01Icon,
  LeftToRightListDashIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  buildMarkdownTocTree,
  type MarkdownHeading,
  type MarkdownTocNode,
} from '@shared/markdown-toc'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { cardIn, cardOut } from '@renderer/lib/motion'
import { useBackLayer } from '@renderer/stores/back-layers'
import './markdown-toc.css'

const TOC_GLIDE: GlideFillOptions = {
  // Rows touch, so whatever is no row is the space around the list, where the fill fades out.
  resolve: (target) => target.closest('.k-toc__row'),
  ownsFill: (row) => row.matches('[data-active]'),
}

export interface MarkdownTocTriggerProps {
  open: boolean
  count: number
  variant: 'bar' | 'float'
  /** In float mode, collapses label to icon-only on narrow viewports. */
  compact?: boolean
  controlsId?: string
  onToggle: () => void
}

/** Collapsible Table of Contents toggle button shared by Markdown file preview and document viewer. */
export function MarkdownTocTrigger({
  open,
  count,
  variant,
  compact = false,
  controlsId,
  onToggle,
}: MarkdownTocTriggerProps) {
  const { t } = useTranslation('common')
  const actionLabel = open ? t('toc.hide') : t('toc.show')
  const countLabel = t('toc.count', { count })
  const showText = !(variant === 'float' && compact)

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-markdown-toc-trigger=""
            data-variant={variant}
            data-compact={compact || undefined}
            className="k-toc-trigger app-region-no-drag"
            aria-label={`${actionLabel} (${countLabel})`}
            aria-expanded={open}
            aria-pressed={open}
            aria-controls={controlsId}
            onClick={onToggle}
          />
        }
      >
        <HugeiconsIcon
          icon={LeftToRightListDashIcon}
          size={variant === 'bar' ? 14 : 15}
          strokeWidth={1.9}
        />
        {showText && <span>{t('toc.short')}</span>}
      </TooltipTrigger>
      <TooltipContent>{`${actionLabel} · ${countLabel}`}</TooltipContent>
    </Tooltip>
  )
}

export interface MarkdownTocPanelProps {
  id?: string
  open: boolean
  /** True when floating over narrow content; closes on outside click, Escape, or selecting a heading. */
  popped: boolean
  headings: readonly MarkdownHeading[]
  activeId: string | null
  onSelect: (heading: MarkdownHeading) => void
  onClose: () => void
}

function pruneTocTree(
  nodes: readonly MarkdownTocNode<MarkdownHeading>[],
  needle: string,
): MarkdownTocNode<MarkdownHeading>[] {
  const out: MarkdownTocNode<MarkdownHeading>[] = []
  for (const node of nodes) {
    const children = pruneTocTree(node.children, needle)
    const matched = node.item.text.toLocaleLowerCase().includes(needle)
    if (matched || children.length > 0) {
      out.push({ item: node.item, children })
    }
  }
  return out
}

function collectVisibleIds(
  nodes: readonly MarkdownTocNode<MarkdownHeading>[],
  collapsed: ReadonlySet<string>,
  filtering: boolean,
  out: string[] = [],
): string[] {
  for (const node of nodes) {
    out.push(node.item.id)
    if (node.children.length > 0 && (filtering || !collapsed.has(node.item.id))) {
      collectVisibleIds(node.children, collapsed, filtering, out)
    }
  }
  return out
}

/**
 * Collapsible H1-H6 Table of Contents card with search filter, independent section fold toggles,
 * active-section highlight, auto-scroll of the active row, and full keyboard navigation.
 */
export function MarkdownTocPanel({
  id,
  open,
  popped,
  headings,
  activeId,
  onSelect,
  onClose,
}: MarkdownTocPanelProps) {
  const { t } = useTranslation('common')
  const reduce = useReducedMotionConfig()
  const panelRef = useRef<HTMLElement>(null)
  const treeRef = useRef<HTMLElement>(null)
  // A ref rather than an effect: the tree mounts and unmounts with the panel's own animation.
  const attachTree = useCallback((tree: HTMLElement) => {
    treeRef.current = tree
    const detach = supportsFineHover() ? attachGlideFill(tree, TOC_GLIDE) : undefined
    return () => {
      treeRef.current = null
      detach?.()
    }
  }, [])
  const linkRefs = useRef(new Map<string, HTMLButtonElement>())
  const hoveringRef = useRef(false)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())

  useBackLayer(open && popped, onClose)

  const needle = query.trim().toLocaleLowerCase()
  const filtering = needle !== ''

  const fullTree = useMemo(() => buildMarkdownTocTree(headings), [headings])
  const visibleTree = useMemo(
    () => (filtering ? pruneTocTree(fullTree, needle) : fullTree),
    [fullTree, filtering, needle],
  )
  const visibleIds = useMemo(
    () => collectVisibleIds(visibleTree, collapsed, filtering),
    [visibleTree, collapsed, filtering],
  )

  // Close popped panel on outside pointer press or Escape (without fighting the trigger button).
  useEffect(() => {
    if (!open || !popped) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target) return
      if (panelRef.current?.contains(target) || target.closest('[data-markdown-toc-trigger]')) {
        return
      }
      onClose()
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, popped, onClose])

  // Keep the active heading visible inside the TOC scroll container while scrolling the document.
  useEffect(() => {
    if (!open || !activeId || hoveringRef.current || filtering) return
    const row = linkRefs.current.get(activeId)
    if (!row || !treeRef.current) return
    row.scrollIntoView({ block: 'nearest' })
  }, [open, activeId, filtering])

  const toggleFold = (headingId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(headingId)) next.delete(headingId)
      else next.add(headingId)
      return next
    })
  }

  const pickHeading = (heading: MarkdownHeading) => {
    onSelect(heading)
    if (popped) onClose()
  }

  const parentIdSet = useMemo(() => {
    const out = new Set<string>()
    const walk = (nodes: readonly MarkdownTocNode<MarkdownHeading>[]) => {
      for (const node of nodes) {
        if (node.children.length > 0) {
          out.add(node.item.id)
          walk(node.children)
        }
      }
    }
    walk(visibleTree)
    return out
  }, [visibleTree])

  const onTreeKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const activeEl = document.activeElement
    const currentId = activeEl instanceof HTMLElement ? activeEl.dataset.tocId : undefined
    if (!currentId) return
    const idx = visibleIds.indexOf(currentId)
    if (idx < 0) return

    let nextId: string | undefined
    switch (event.key) {
      case 'ArrowDown':
        nextId = visibleIds[idx + 1]
        break
      case 'ArrowUp':
        nextId = idx > 0 ? visibleIds[idx - 1] : undefined
        break
      case 'ArrowLeft':
        if (!filtering && parentIdSet.has(currentId) && !collapsed.has(currentId)) {
          event.preventDefault()
          toggleFold(currentId)
        }
        return
      case 'ArrowRight':
        if (!filtering && parentIdSet.has(currentId) && collapsed.has(currentId)) {
          event.preventDefault()
          toggleFold(currentId)
        }
        return
      case 'Home':
        nextId = visibleIds[0]
        break
      case 'End':
        nextId = visibleIds[visibleIds.length - 1]
        break
      case 'Escape':
        event.preventDefault()
        onClose()
        return
      default:
        return
    }
    if (nextId) {
      event.preventDefault()
      linkRefs.current.get(nextId)?.focus()
    }
  }

  const motionProps = reduce
    ? { initial: false as const, exit: { opacity: 0, transition: { duration: 0 } } }
    : {
        initial: popped ? { opacity: 0, y: -8 } : { opacity: 0, x: -12 },
        animate: { opacity: 1, x: 0, y: 0, transition: cardIn },
        exit: popped
          ? { opacity: 0, y: -8, transition: cardOut }
          : { opacity: 0, x: -12, transition: cardOut },
      }

  const renderItem = (node: MarkdownTocNode<MarkdownHeading>, depth: number) => {
    const { item, children } = node
    const hasChildren = children.length > 0
    const expanded = filtering || !collapsed.has(item.id)
    const isActive = item.id === activeId
    return (
      <li key={item.id} className="k-toc__item">
        <div
          className="k-toc__row"
          data-level={item.level}
          data-active={isActive || undefined}
          style={{ '--k-toc-depth': depth } as CSSProperties}
        >
          {hasChildren ? (
            <button
              type="button"
              className="k-toc__chev"
              aria-expanded={expanded}
              aria-label={expanded ? t('toc.collapseSection') : t('toc.expandSection')}
              tabIndex={-1}
              onClick={() => toggleFold(item.id)}
            >
              <HugeiconsIcon icon={ArrowRight01Icon} size={11} strokeWidth={2} />
            </button>
          ) : (
            <span className="k-toc__spacer" aria-hidden="true" />
          )}
          <button
            ref={(el) => {
              if (el) linkRefs.current.set(item.id, el)
              else linkRefs.current.delete(item.id)
            }}
            type="button"
            data-toc-id={item.id}
            className="k-toc__link"
            title={item.text}
            aria-current={isActive ? 'location' : undefined}
            onClick={() => pickHeading(item)}
          >
            {item.text}
          </button>
        </div>
        {hasChildren && expanded && (
          <ul className="k-toc__list" role="group">
            {children.map((child) => renderItem(child, depth + 1))}
          </ul>
        )}
      </li>
    )
  }

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.aside
          ref={panelRef}
          id={id}
          aria-label={t('toc.title')}
          className="k-toc-panel"
          data-pop={popped || undefined}
          data-docked={!popped || undefined}
          onPointerEnter={() => {
            hoveringRef.current = true
          }}
          onPointerLeave={() => {
            hoveringRef.current = false
          }}
          {...motionProps}
        >
          <div className="k-toc-panel__head">
            <div className="k-toc-panel__title">
              <span>{t('toc.short')}</span>
              <span className="k-toc-panel__count">
                {t('toc.count', { count: headings.length })}
              </span>
            </div>
            <div className="k-toc-panel__acts">
              <button
                type="button"
                className="k-toc-panel__icon-btn"
                aria-label={t('toc.search')}
                title={t('toc.search')}
                aria-pressed={searching}
                onClick={() => {
                  setSearching((on) => !on)
                  setQuery('')
                }}
              >
                <HugeiconsIcon icon={Search01Icon} size={14} strokeWidth={1.9} />
              </button>
              <button
                type="button"
                className="k-toc-panel__icon-btn"
                aria-label={t('actions.close')}
                title={t('actions.close')}
                onClick={onClose}
              >
                <HugeiconsIcon icon={Cancel01Icon} size={14} strokeWidth={1.9} />
              </button>
            </div>
          </div>
          {searching && (
            <div className="k-toc-panel__search">
              <input
                autoFocus
                type="search"
                value={query}
                placeholder={t('toc.find')}
                aria-label={t('toc.search')}
                className="k-toc-panel__find"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    event.stopPropagation()
                    if (query) {
                      setQuery('')
                    } else {
                      setSearching(false)
                    }
                  }
                }}
              />
            </div>
          )}
          <nav ref={attachTree} aria-label={t('toc.title')} className="k-toc-panel__tree">
            {filtering && visibleTree.length === 0 ? (
              <div className="k-toc-panel__empty">
                <span>{t('toc.noMatch', { query: query.trim() })}</span>
                <button type="button" className="k-toc-panel__clear" onClick={() => setQuery('')}>
                  {t('toc.showAll')}
                </button>
              </div>
            ) : (
              <ul className="k-toc__list" onKeyDown={onTreeKeyDown}>
                {visibleTree.map((node) => renderItem(node, 0))}
              </ul>
            )}
          </nav>
          {popped && (
            <div className="k-toc-panel__foot">
              <kbd>↑</kbd>
              <kbd>↓</kbd>
              <span>{t('toc.popMove')}</span>
              <kbd>↵</kbd>
              <span>{t('toc.popGo')}</span>
              <span className="k-toc-panel__foot-sp" />
              <span>{t('toc.closesOnPick')}</span>
            </div>
          )}
        </motion.aside>
      )}
    </AnimatePresence>
  )
}
