import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { pageChipCount } from './page-names'
import { useShell } from './viewer-shell-context'
import './page-chip.css'

/** How long the chip stays lit after the page on screen changes. */
const FLASH_MS = 900

/**
 * The canvas's place at the content's top left: the Pages button, and a chip that names the page
 * on screen and how many there are, or the frame opened on it. Either opens the Pages card.
 */
export function PageChip({
  pageId,
  name,
  index,
  count,
  frame,
  writer,
  variant = 'float',
  showToggle = true,
}: {
  pageId: string
  name: string
  index: number
  count: number
  /** The frame opened at reading size, by its name. */
  frame: string | null
  /** The agent writing on another page, whose mark the chip carries. */
  writer?: { name: string; mark: ReactNode } | null
  /** `float`: over the canvas in the main area; `bar`: flat 24 px controls in the side panel bar. */
  variant?: 'float' | 'bar'
  /** Whether to show the separate Pages toggle button before the place chip. */
  showToggle?: boolean
}) {
  const { t } = useTranslation('artifacts')
  const left = useShell().leftCard
  const open = left?.shown ?? false
  const toggle = () => left?.setShown(!open)

  // Landing on another page lights the chip once.
  const [shownPage, setShownPage] = useState(pageId)
  const [flash, setFlash] = useState(false)
  if (shownPage !== pageId) {
    setShownPage(pageId)
    if (!prefersReducedMotion()) setFlash(true)
  }
  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(false), FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash, pageId])

  const place = pageChipCount(name, index, count)
  const countText =
    place.kind === 'total'
      ? t('pages.chipTotal', { count: place.count })
      : t('pages.chipPlace', { at: place.at, count: place.count })

  if (variant === 'bar') {
    return (
      <>
        {showToggle && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={t('pages.title')}
                  aria-pressed={open}
                  onClick={toggle}
                  className="kp-tool avs-ctx__nav"
                />
              }
            >
              <Icon icon={Layers01Icon} size={15} />
            </TooltipTrigger>
            <TooltipContent>{t('pages.title')}</TooltipContent>
          </Tooltip>
        )}
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t('pages.chipLabel', { page: name, where: frame ?? countText })}
          onClick={toggle}
          className="avs-ctx__chip"
          data-flash={flash || undefined}
        >
          <span className="avs-ctx__chip-name">{name}</span>
          {frame ? (
            <span className="avs-ctx__chip-crumb">
              <Icon icon={ArrowRight01Icon} size={11} />
              <span>{frame}</span>
            </span>
          ) : (
            <small>{countText}</small>
          )}
          {writer && (
            <span className="avs-ctx__chip-writer" title={writer.name}>
              {writer.mark}
            </span>
          )}
          <Icon icon={ArrowDown01Icon} size={11} />
        </button>
      </>
    )
  }

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={t('pages.title')}
              aria-pressed={open}
              onClick={toggle}
              className="k-pchip-btn"
            />
          }
        >
          <Icon icon={Layers01Icon} size={16} />
        </TooltipTrigger>
        <TooltipContent>{t('pages.title')}</TooltipContent>
      </Tooltip>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('pages.chipLabel', { page: name, where: frame ?? countText })}
        onClick={toggle}
        className="k-pchip"
        data-open={open || undefined}
        data-flash={flash || undefined}
      >
        <span className="k-pchip__name">{name}</span>
        {frame ? (
          <span className="k-pchip__crumb">
            <Icon icon={ArrowRight01Icon} size={12} />
            <span>{frame}</span>
          </span>
        ) : (
          <span className="k-pchip__count">{countText}</span>
        )}
        {writer && (
          <span className="k-pchip__writer" title={writer.name}>
            {writer.mark}
          </span>
        )}
        <Icon icon={ArrowDown01Icon} size={12} />
      </button>
    </>
  )
}
