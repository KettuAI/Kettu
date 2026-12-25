// A dialog of the Marketplace: the thing it is about on top, with its name and one line, then what
// there is to decide, and the buttons at its foot. The first word of the foot stands on the left.

import './market-styles'
import type { ReactNode } from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { cn } from '@renderer/lib/utils'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
import { DIALOG_WIDTHS, type MarketDialogWidth } from './market-dialog-width'

export function MarketDialog({
  open,
  onOpenChange,
  width = 'form',
  surface,
  className,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  width?: MarketDialogWidth
  /** Set where it takes a secret or decides what may run, so no theme or page can draw over it. */
  surface?: ProtectedSurfaceKind
  className?: string
  children: ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        {...(surface ? { protected: true, surface } : {})}
        className={cn(
          'mkt-over mkt-box block gap-0 overflow-x-hidden overflow-y-auto p-0',
          DIALOG_WIDTHS[width],
          className,
        )}
      >
        {open && children}
      </DialogContent>
    </Dialog>
  )
}

/** Its head: a tile or a picture, the title, one line, and the way out. */
export function MarketDialogHead({
  tile,
  title,
  line,
}: {
  tile: ReactNode
  title: ReactNode
  line?: ReactNode
}) {
  return (
    <header>
      {tile}
      <div>
        <DialogTitle className="mkt-box__title">{title}</DialogTitle>
        {line ? (
          <DialogDescription className="mkt-box__line">{line}</DialogDescription>
        ) : (
          <DialogDescription className="sr-only">{title}</DialogDescription>
        )}
      </div>
      <MarketDialogClose />
    </header>
  )
}

export function MarketDialogClose() {
  const { t } = useTranslation('common')
  return (
    <DialogClose
      render={<button type="button" className="mkt-ib" aria-label={t('actions.close')} />}
    >
      <Icon icon={Cancel01Icon} size={16} />
    </DialogClose>
  )
}

export function MarketDialogBody({ children }: { children: ReactNode }) {
  return <div className="mkt-box__b">{children}</div>
}

/** `start` stands on the left of the foot: a quiet button, or a word about what happens. */
export function MarketDialogFoot({ start, children }: { start?: ReactNode; children: ReactNode }) {
  return (
    <footer>
      {start}
      <span />
      {children}
    </footer>
  )
}

/** Why what the dialog was to do did not happen. */
export function MarketDialogError({ children }: { children: string | null }) {
  if (!children) return null
  return (
    <p className="mkt-box__error" role="alert" data-selectable="">
      {children}
    </p>
  )
}

/** A named part of a dialog. */
export function DialogPart({
  label,
  optional = false,
  children,
}: {
  label?: ReactNode
  optional?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div>
      {label && (
        <div className="mkt-box__label">
          {label}
          {optional && <i>{t('market.add.optional')}</i>}
        </div>
      )}
      {children}
    </div>
  )
}

/** The tile of a dialog that is about no one thing. */
export function GlyphTile({ icon }: { icon: IconSvgElement }) {
  return (
    <span className="k-mkt-tile mkt-glyph" data-filled="" aria-hidden>
      <Icon icon={icon} size={20} />
    </span>
  )
}
