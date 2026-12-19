import * as React from 'react'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { cn } from 'cn'

import { Button } from '@renderer/components/ui/button'
import {
  ProtectedDialogContext,
  ProtectedHostModeContext,
  ProtectedPortalContext,
  useProtectedContainer,
  useProtectedDialogState,
  useProtectedOverlayContainer,
} from '@renderer/components/ui/protected-surface'
import { HostModalLayerContext, useHostModalContainer } from '@renderer/components/ui/top-layer'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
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
}: DialogPrimitive.Root.Props & {
  /** Whether mobile browser back navigation tracks and dismisses this dialog automatically. */
  trackHistory?: boolean
  /** Isolates this dialog in a theme-proof top-layer shadow root. */
  protected?: boolean
  /** Trust category reported on the isolated shadow host when protected. */
  surface?: ProtectedSurfaceKind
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
  const isolate = Boolean(isProtected ?? dialogState?.protected) && container === undefined
  const hostTopLayer = !isolate && outerProtected === null && container === undefined
  const resolvedSurface = surface ?? dialogState?.surface ?? 'confirm'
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
        <HostModalLayerContext value={hostModal.layerId}>{children}</HostModalLayerContext>
      </DialogPrimitive.Portal>
    )
  }
  return (
    <DialogPrimitive.Portal
      data-slot="dialog-portal"
      container={container ?? outerProtected ?? undefined}
      {...props}
    >
      {children}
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

function DialogContent({
  className,
  children,
  showCloseButton = true,
  forceOverlay = false,
  protected: isProtected,
  surface,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean
  /** Dims the window again over another dialog, which Base UI leaves to the first one. */
  forceOverlay?: boolean
  /** Isolates this dialog in a theme-proof top-layer shadow root. */
  protected?: boolean
  /** Trust category reported on the isolated shadow host when protected. */
  surface?: ProtectedSurfaceKind
}) {
  const { t } = useTranslation('common')
  return (
    <DialogPortal protected={isProtected} surface={surface}>
      <DialogOverlay forceRender={forceOverlay} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        data-kettu-slot="dialog"
        data-overlay-layer=""
        className={cn(
          'fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 grid-cols-1 gap-4 rounded-dialog bg-(--shell-card) p-5 text-ui text-(--shell-ink) shadow-(--shell-dialog-shadow) duration-(--duration-fast) ease-standard outline-none sm:max-w-sm phone:max-h-[calc(100dvh-2rem)] phone:overflow-y-auto data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={<Button variant="ghost" className="absolute top-2 right-2" size="icon-sm" />}
          >
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} />
            <span className="sr-only">{t('actions.close')}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="dialog-header" className={cn('flex flex-col gap-2', className)} {...props} />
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
    <div
      data-slot="dialog-footer"
      className={cn('flex flex-col-reverse gap-1.5 pt-1 sm:flex-row sm:justify-end', className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          {t('actions.close')}
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-subheading font-semibold text-(--shell-ink)', className)}
      {...props}
    />
  )
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        'text-hint text-pretty text-(--shell-muted) *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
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
