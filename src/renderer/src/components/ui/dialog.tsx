import * as React from 'react'
import { MenuLook } from '@renderer/components/ui/menu-look'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { cn } from 'cn'

import { Button } from '@renderer/components/ui/button'
import {
  ProtectedDialogContext,
  ProtectedHostModeContext,
  ProtectedPortalContext,
  TrustSurface,
  useProtectedContainer,
  useProtectedDialogState,
  useProtectedOverlayContainer,
  type ProtectedDialogProps,
} from '@renderer/components/ui/protected-surface'
import { useIsolatesTrust } from '@renderer/components/ui/protected-surface-context'
import { HostModalLayerContext, useHostModalContainer } from '@renderer/components/ui/top-layer'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
import { useDialogFrame } from '@renderer/components/ui/dialog-frame-context'
import { DialogPiece, ThemedDialog } from '@renderer/components/ui/themed-dialog'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'

function Dialog({
  open,
  defaultOpen,
  onOpenChange,
  trackHistory = true,
  protected: isProtected = false,
  surface = 'confirm',
  activationKey,
  ...props
}: DialogPrimitive.Root.Props &
  ProtectedDialogProps & {
    /** Whether mobile browser back navigation tracks and dismisses this dialog automatically. */
    trackHistory?: boolean
    /** Promotes the dialog to the top of its layer tier when a new request replaces an open one. */
    activationKey?: string | number | null
  }) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { modal: trackHistory })
  const state = React.useMemo(
    () => ({ open: ctrl.open, protected: isProtected, surface, activationKey }),
    [ctrl.open, isProtected, surface, activationKey],
  )
  return (
    <ProtectedDialogContext value={state}>
      <DialogPrimitive.Root data-slot="dialog" open={ctrl.open} onOpenChange={change} {...props} />
    </ProtectedDialogContext>
  )
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  container,
  protected: isProtected,
  surface,
  children,
  ...props
}: DialogPrimitive.Portal.Props & {
  protected?: boolean
  surface?: ProtectedSurfaceKind
}) {
  const dialogState = useProtectedDialogState()
  const outerProtected = useProtectedContainer()
  const resolvedSurface = surface ?? dialogState?.surface ?? 'confirm'
  const asksForTrust = Boolean(isProtected ?? dialogState?.protected)
  const isolate = useIsolatesTrust(resolvedSurface) && asksForTrust && container === undefined
  const trust = asksForTrust && !isolate ? resolvedSurface : null
  const hostTopLayer = !isolate && outerProtected === null && container === undefined
  const overlay = useProtectedOverlayContainer(
    isolate,
    dialogState?.open ?? true,
    resolvedSurface,
    dialogState?.activationKey,
  )
  const hostModal = useHostModalContainer(
    hostTopLayer,
    dialogState?.open ?? true,
    dialogState?.activationKey,
  )
  if (isolate) {
    if (!overlay.container) return null
    return (
      <DialogPrimitive.Portal data-slot="dialog-portal" container={overlay.container} {...props}>
        {overlay.portalProbe}
        <ProtectedPortalContext value={overlay.container}>
          <ProtectedHostModeContext value="overlay">{children}</ProtectedHostModeContext>
        </ProtectedPortalContext>
      </DialogPrimitive.Portal>
    )
  }
  if (hostTopLayer) {
    if (!hostModal.container) return null
    return (
      <DialogPrimitive.Portal data-slot="dialog-portal" container={hostModal.container} {...props}>
        {hostModal.portalProbe}
        <HostModalLayerContext value={hostModal.layerId}>
          <TrustSurface of={trust}>{children}</TrustSurface>
        </HostModalLayerContext>
      </DialogPrimitive.Portal>
    )
  }
  return (
    <DialogPrimitive.Portal
      data-slot="dialog-portal"
      container={container ?? outerProtected ?? undefined}
      {...props}
    >
      <TrustSurface of={trust}>{children}</TrustSurface>
    </DialogPrimitive.Portal>
  )
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

// No drag region: the desk under it would take the click that closes the overlay.
function DialogOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        'app-region-no-drag fixed inset-0 isolate z-50 bg-(--shell-scrim) duration-(--duration-fast) ease-standard data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  )
}

type DialogSize = 'confirm' | 'form' | 'wide' | 'viewer'

const DIALOG_WIDTH: Record<DialogSize, string> = {
  confirm: 'w-[calc(100%-2rem)] sm:max-w-105',
  form: 'w-[calc(100%-2rem)] sm:max-w-130',
  wide: 'w-[calc(100%-2rem)] sm:max-w-160',
  viewer:
    'max-h-[min(calc(100dvh-4rem),var(--dialog-room))] w-[calc(100%-4rem)] max-w-[calc(100%-4rem)] sm:max-w-270',
}

function DialogContent({
  children,
  size = 'form',
  showCloseButton = false,
  forceOverlay = true,
  protected: isProtected,
  surface,
  ...props
}: DialogPrimitive.Popup.Props & {
  /** Settled dialog width tier: confirm 420, form 520, wide 640, viewer min(100%-64, 1080). */
  size?: DialogSize
  showCloseButton?: boolean
  /** Dims the window again over another dialog, which Base UI leaves to the first one. */
  forceOverlay?: boolean
  /** Classes that Kettu's own styles for what is in it look for around it. */
  scope?: string
  /** Isolates this dialog in a theme-proof top-layer shadow root. */
  protected?: boolean
  /** Trust category reported on the isolated shadow host when protected. */
  surface?: ProtectedSurfaceKind
}) {
  return (
    <DialogPortal protected={isProtected} surface={surface}>
      <DialogOverlay forceRender={forceOverlay} />
      <DialogPopup size={size} showCloseButton={showCloseButton} {...props}>
        {children}
      </DialogPopup>
    </DialogPortal>
  )
}

/** The popup itself, inside the portal, where it is known whether a theme may draw it. */
function DialogPopup({
  className,
  children,
  size,
  showCloseButton,
  scope,
  ...props
}: DialogPrimitive.Popup.Props & {
  size: DialogSize
  showCloseButton: boolean
  scope?: string
}) {
  const { t } = useTranslation('common')
  const themed = useThemedSurface('dialog.frame')
  const closeButton = (
    <DialogPrimitive.Close
      data-slot="dialog-close"
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          className={cn(
            !themed && 'absolute top-4.5 right-4.5',
            'rounded-lg text-(--shell-muted) hover:bg-(--shell-hover) hover:text-(--shell-ink)',
          )}
        />
      }
    >
      <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} />
      <span className="sr-only">{t('actions.close')}</span>
    </DialogPrimitive.Close>
  )
  // A dialog opened from the sidebar keeps the app's own menu look.
  const content = <MenuLook value="default">{children}</MenuLook>
  const own = (
    <DialogPrimitive.Popup
      data-slot="dialog-content"
      data-kettu-slot="dialog"
      data-overlay-layer=""
      data-size={size}
      data-has-close={showCloseButton ? '' : undefined}
      className={cn(
        'group/dialog-content fixed top-1/2 left-1/2 z-50 grid max-h-(--dialog-room) -translate-x-1/2 -translate-y-1/2 grid-cols-1 gap-3.5 overflow-x-hidden overflow-y-auto rounded-dialog bg-app px-6 py-5 text-left text-ui text-(--shell-text) shadow-(--shell-dialog-shadow) duration-(--duration-fast) ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        DIALOG_WIDTH[size],
        scope,
        className,
      )}
      {...props}
    >
      {content}
      {showCloseButton && closeButton}
    </DialogPrimitive.Popup>
  )
  if (!themed) return own
  return (
    <ThemedDialog
      of={themed}
      kind="dialog"
      size={size}
      width={DIALOG_WIDTH[size]}
      popup={
        <DialogPrimitive.Popup
          data-slot="dialog-content"
          data-kettu-slot="dialog"
          data-overlay-layer=""
          {...props}
        />
      }
      scope={scope}
      className={typeof className === 'string' ? className : undefined}
      closes={showCloseButton}
      close={({ element, native }) => (
        <DialogPrimitive.Close
          data-slot="dialog-close"
          aria-label={t('actions.close')}
          nativeButton={native}
          render={element}
        />
      )}
      closeButton={closeButton}
      fallback={own}
    >
      {content}
    </ThemedDialog>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  const framed = useDialogFrame() !== null
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        'flex min-w-0 shrink-0 flex-col gap-1.5 text-left',
        framed && 'empty:hidden',
        className,
      )}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  showCloseButton?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <DialogPiece name="footer">
      {(moved) => (
        <div
          data-slot="dialog-footer"
          className={cn(
            moved
              ? className && 'flex w-full flex-wrap items-center justify-end gap-2'
              : 'flex min-w-0 shrink-0 flex-col-reverse gap-2 pt-0.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end',
            moved && !className && 'contents',
            className,
          )}
          {...props}
        >
          {children}
          {showCloseButton && (
            <DialogPrimitive.Close render={<Button variant="outline" size="md" />}>
              {t('actions.close')}
            </DialogPrimitive.Close>
          )}
        </div>
      )}
    </DialogPiece>
  )
}

/** A title or a line for screen readers alone has no place in a frame. */
const isHidden = (className: unknown): boolean =>
  typeof className === 'string' && className.split(' ').includes('sr-only')

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPiece name="title" stays={isHidden(className)}>
      {(moved) => (
        <DialogPrimitive.Title
          data-slot="dialog-title"
          className={cn(
            moved
              ? 'm-0 min-w-0 max-w-full wrap-anywhere'
              : 'min-w-0 max-w-full text-[calc(16px*var(--type-scale-heading)*var(--ui-scale))] leading-6 font-medium tracking-[-0.1px] wrap-anywhere text-(--shell-strong) group-data-[has-close]/dialog-content:pr-8',
            className,
          )}
          {...props}
        />
      )}
    </DialogPiece>
  )
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPiece name="description" stays={isHidden(className)}>
      {(moved) => (
        <DialogPrimitive.Description
          data-slot="dialog-description"
          className={cn(
            moved
              ? 'm-0 min-w-0 max-w-full wrap-anywhere *:[a]:underline *:[a]:underline-offset-3'
              : 'min-w-0 max-w-full text-ui leading-5 text-pretty wrap-anywhere text-(--shell-text) *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
            className,
          )}
          {...props}
        />
      )}
    </DialogPiece>
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
