// The card a model chip shows while pointed at: its id, context length and prices, and the way to
// edit them. One card for the whole list, placed against the chip.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { PencilEdit02Icon } from '@hugeicons/core-free-icons'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  formatContextWindowCompact,
  formatModelPriceAmount,
  resolveFloatingTooltipPosition,
} from '@shared/provider-model-display'
import type { ProviderModel } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { hasCaptionButtons, TITLE_ROW } from '@renderer/lib/platform'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { SetButton } from '../controls'

/** The card stays this long after the pointer left, so it can be reached across the gap. */
const LEAVE_MS = 140

interface Hovered {
  modelId: string
  anchor: HTMLElement
}

function placeCard(card: HTMLElement, anchor: HTMLElement): void {
  if (!anchor.isConnected) {
    card.style.visibility = 'hidden'
    return
  }
  const { width, height } = card.getBoundingClientRect()
  const { top, left } = resolveFloatingTooltipPosition(
    anchor.getBoundingClientRect(),
    { width, height },
    {
      width: window.innerWidth,
      height: window.innerHeight,
      topPadding: hasCaptionButtons ? TITLE_ROW : 8,
    },
  )
  card.style.top = `${top}px`
  card.style.left = `${left}px`
  card.style.visibility = 'visible'
}

/** Closes the card when what holds its chip scrolls, or the window changes. */
function useDismiss(anchor: HTMLElement | null, close: () => void): void {
  useEffect(() => {
    if (!anchor) return
    const onScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Node && !target.contains(anchor)) return
      close()
    }
    // A protected surface keeps its content in a shadow root, whose scrolling stays inside it.
    const root = anchor.getRootNode()
    root.addEventListener('scroll', onScroll, true)
    if (root !== document) document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    return () => {
      root.removeEventListener('scroll', onScroll, true)
      if (root !== document) document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
    }
  }, [anchor, close])
}

export interface ModelHoverCard {
  card: ReactNode
  /** Spread on each chip. */
  chipProps: (model: ProviderModel) => {
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => void
    onPointerLeave: () => void
    onContextMenu?: (event: React.MouseEvent<HTMLElement>) => void
  }
  close: () => void
}

export function useModelHoverCard(
  models: readonly ProviderModel[],
  onEdit?: (model: ProviderModel) => void,
): ModelHoverCard {
  const { t } = useTranslation('settings')
  const [hovered, setHovered] = useState<Hovered | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const container = useProtectedContainer()

  const keep = useCallback(() => window.clearTimeout(timer.current), [])
  const close = useCallback(() => {
    window.clearTimeout(timer.current)
    setHovered(null)
  }, [])
  const leave = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setHovered(null), LEAVE_MS)
  }, [])
  useEffect(() => keep, [keep])

  const model = useMemo(
    () => (hovered ? (models.find((item) => item.id === hovered.modelId) ?? null) : null),
    [hovered, models],
  )
  const anchor = model ? (hovered?.anchor ?? null) : null
  useOverlayPresence(anchor !== null, { passive: true })
  useDismiss(anchor, close)
  useLayoutEffect(() => {
    if (cardRef.current && anchor) placeCard(cardRef.current, anchor)
  }, [anchor, model])

  const edit = (target: ProviderModel) => {
    close()
    onEdit?.(target)
  }

  const chipProps: ModelHoverCard['chipProps'] = (target) => ({
    onPointerEnter: (event) => {
      if (event.pointerType === 'touch') return
      keep()
      setHovered({ modelId: target.id, anchor: event.currentTarget })
    },
    onPointerLeave: leave,
    ...(onEdit
      ? {
          onContextMenu: (event) => {
            event.preventDefault()
            edit(target)
          },
        }
      : {}),
  })

  const host = container ?? (typeof document === 'undefined' ? null : document.body)
  if (!model || !host) return { card: null, chipProps, close }

  const context = formatContextWindowCompact(model.contextWindow)
  const { price } = model
  const perMillion = (amount: number) =>
    t('providers.models.perMillion', { amount: formatModelPriceAmount(amount, price?.currency) })
  const name = model.name || model.id
  const card = createPortal(
    <HostPopoverTopLayer>
      <div
        ref={cardRef}
        className="kmp-mcard"
        data-overlay-layer=""
        style={{ visibility: 'hidden' }}
        onPointerEnter={keep}
        onPointerLeave={leave}
      >
        <div className="kmp-mcard__h">
          <b>{name}</b>
          {model.isNew && <span className="kmp-new">{t('providers.models.new')}</span>}
          {model.missingUpstream && <span className="kmp-gone">{t('providers.models.gone')}</span>}
          {onEdit && (
            <SetButton
              variant="ghost"
              size="sm"
              aria-label={t('providers.models.editNamed', { model: name })}
              icon={<Icon icon={PencilEdit02Icon} size={13} />}
              onClick={() => edit(model)}
            />
          )}
        </div>
        {name !== model.id && <code>{model.id}</code>}
        {(context || price) && (
          <dl>
            {context && (
              <>
                <dt>{t('providers.models.context')}</dt>
                <dd>{context}</dd>
              </>
            )}
            {price && (
              <>
                <dt>{t('providers.models.inputPrice')}</dt>
                <dd>{perMillion(price.input)}</dd>
                <dt>{t('providers.models.outputPrice')}</dt>
                <dd>{perMillion(price.output)}</dd>
              </>
            )}
          </dl>
        )}
      </div>
    </HostPopoverTopLayer>,
    host,
  )
  return { card, chipProps, close }
}
