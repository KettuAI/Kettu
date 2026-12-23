'use client'

import * as React from 'react'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { cn } from 'cn'

import { Button } from '@renderer/components/ui/button'
import { useDialogFrame } from '@renderer/components/ui/dialog-frame-context'
import { DialogPiece, ThemedDialog } from '@renderer/components/ui/themed-dialog'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'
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
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'

function AlertDialog({
  open,
  defaultOpen,
  onOpenChange,
  protected: isProtected = false,
  surface = 'confirm',
  activationKey,
  ...props
}: AlertDialogPrimitive.Root.Props &
  ProtectedDialogProps & {
    /** Promotes the dialog to the top of its layer tier when a new request replaces an open one. */
    activationKey?: string | number | null
  }) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { modal: true })
  const state = React.useMemo(
    () => ({ open: ctrl.open, protected: isProtected, surface, activationKey }),
    [ctrl.open, isProtected, surface, activationKey],
  )
  return (
    <ProtectedDialogContext value={state}>
      <AlertDialogPrimitive.Root
        data-slot="alert-dialog"
        open={ctrl.open}
        onOpenChange={change}
        {...props}
      />
    </ProtectedDialogContext>
  )
}

function AlertDialogTrigger({ ...props }: AlertDialogPrimitive.Trigger.Props) {
  return <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />
}

function AlertDialogPortal({
  container,
  protected: isProtected,
  surface,
  children,
  ...props
}: AlertDialogPrimitive.Portal.Props & {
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
      <AlertDialogPrimitive.Portal
        data-slot="alert-dialog-portal"
        container={overlay.container}
        {...props}
      >
        {overlay.portalProbe}
        <ProtectedPortalContext value={overlay.container}>
          <ProtectedHostModeContext value="overlay">{children}</ProtectedHostModeContext>
        </ProtectedPortalContext>
      </AlertDialogPrimitive.Portal>
    )
  }
  if (hostTopLayer) {
    if (!hostModal.container) return null
    return (
      <AlertDialogPrimitive.Portal
        data-slot="alert-dialog-portal"
        container={hostModal.container}
        {...props}
      >
        {hostModal.portalProbe}
        <HostModalLayerContext value={hostModal.layerId}>
          <TrustSurface of={trust}>{children}</TrustSurface>
        </HostModalLayerContext>
      </AlertDialogPrimitive.Portal>
    )
  }
  return (
    <AlertDialogPrimitive.Portal
      data-slot="alert-dialog-portal"
      container={container ?? outerProtected ?? undefined}
      {...props}
    >
      <TrustSurface of={trust}>{children}</TrustSurface>
    </AlertDialogPrimitive.Portal>
  )
}

// No drag region: the desk under it would take the click that closes the overlay.
// forceRender ensures nested confirms (e.g. over Settings) still render a scrim.
function AlertDialogOverlay({
  className,
  forceRender = true,
  ...props
}: AlertDialogPrimitive.Backdrop.Props) {
  return (
    <AlertDialogPrimitive.Backdrop
      data-slot="alert-dialog-overlay"
      forceRender={forceRender}
      className={cn(
        'app-region-no-drag fixed inset-0 isolate z-50 bg-(--shell-scrim) duration-(--duration-fast) ease-standard data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  )
}

type AlertDialogSize = 'confirm' | 'form' | 'wide' | 'viewer' | 'default' | 'sm'

const ALERT_DIALOG_WIDTH: Record<AlertDialogSize, string> = {
  confirm: 'w-[calc(100%-2rem)] sm:max-w-105',
  default: 'w-[calc(100%-2rem)] sm:max-w-105',
  sm: 'w-[calc(100%-2rem)] sm:max-w-105',
  form: 'w-[calc(100%-2rem)] sm:max-w-130',
  wide: 'w-[calc(100%-2rem)] sm:max-w-160',
  viewer:
    'max-h-[min(calc(100dvh-4rem),var(--dialog-room))] w-[calc(100%-4rem)] max-w-[calc(100%-4rem)] sm:max-w-270',
}

function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>): React.RefCallback<T> {
  return (node) => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(node)
      else if (ref && typeof ref === 'object') (ref as React.RefObject<T | null>).current = node
    }
  }
}

function AlertDialogContent(props: AlertDialogPrimitive.Popup.Props & { size?: AlertDialogSize }) {
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay />
      <AlertDialogPopup {...props} />
    </AlertDialogPortal>
  )
}

/** The popup itself, inside the portal, where it is known whether a theme may draw it. */
function AlertDialogPopup({
  className,
  size = 'confirm',
  initialFocus,
  ref,
  ...props
}: AlertDialogPrimitive.Popup.Props & {
  size?: AlertDialogSize
}) {
  const popupRef = React.useRef<HTMLDivElement | null>(null)
  const defaultInitialFocus = React.useCallback(() => {
    const popup = popupRef.current
    if (!popup) return true
    const destructive = popup.querySelector<HTMLElement>(
      '[data-slot="alert-dialog-action"][data-variant="destructive"]',
    )
    if (destructive) {
      const cancel = popup.querySelector<HTMLElement>(
        '[data-slot="alert-dialog-cancel"]:not(:disabled)',
      )
      if (cancel) return cancel
    } else {
      const action = popup.querySelector<HTMLElement>(
        '[data-slot="alert-dialog-action"]:not(:disabled)',
      )
      if (action) return action
    }
    return true
  }, [])
  const themed = useThemedSurface('dialog.frame')
  const own = (
    <AlertDialogPrimitive.Popup
      ref={mergeRefs(popupRef, ref)}
      data-slot="alert-dialog-content"
      data-kettu-slot="dialog"
      data-overlay-layer=""
      data-size={size}
      initialFocus={initialFocus ?? defaultInitialFocus}
      className={cn(
        'group/alert-dialog-content fixed top-1/2 left-1/2 z-50 grid max-h-(--dialog-room) -translate-x-1/2 -translate-y-1/2 grid-cols-1 gap-3.5 overflow-x-hidden overflow-y-auto rounded-dialog bg-app px-6 py-5 text-left text-ui text-(--shell-text) shadow-(--shell-dialog-shadow) duration-(--duration-fast) ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        ALERT_DIALOG_WIDTH[size],
        className,
      )}
      {...props}
    />
  )
  if (!themed) return own
  return (
    <ThemedDialog
      of={themed}
      kind="alert"
      size={size === 'default' || size === 'sm' ? 'confirm' : size}
      width={ALERT_DIALOG_WIDTH[size]}
      popup={
        <AlertDialogPrimitive.Popup
          ref={mergeRefs(popupRef, ref)}
          data-slot="alert-dialog-content"
          data-kettu-slot="dialog"
          data-overlay-layer=""
          initialFocus={initialFocus ?? defaultInitialFocus}
          {...props}
        />
      }
      className={typeof className === 'string' ? className : undefined}
      fallback={own}
    >
      {props.children}
    </ThemedDialog>
  )
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  const framed = useDialogFrame() !== null
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        'grid min-w-0 shrink-0 grid-cols-1 gap-1.5 text-left',
        framed && 'empty:hidden',
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <DialogPiece name="footer">
      {(moved) => (
        <div
          data-slot="alert-dialog-footer"
          className={cn(
            moved
              ? className && 'flex w-full flex-wrap items-center justify-end gap-2'
              : 'flex min-w-0 shrink-0 flex-col-reverse gap-2 pt-0.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end',
            moved && !className && 'contents',
            className,
          )}
          {...props}
        />
      )}
    </DialogPiece>
  )
}

function AlertDialogMedia({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-media"
      className={cn(
        "mb-2 inline-flex size-10 items-center justify-center rounded-md bg-muted *:[svg:not([class*='size-'])]:size-6",
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <DialogPiece name="title">
      {(moved) => (
        <AlertDialogPrimitive.Title
          data-slot="alert-dialog-title"
          className={cn(
            moved
              ? 'm-0 min-w-0 max-w-full wrap-anywhere'
              : 'min-w-0 max-w-full text-[calc(16px*var(--type-scale-heading)*var(--ui-scale))] leading-6 font-medium tracking-[-0.1px] wrap-anywhere text-(--shell-strong)',
            className,
          )}
          {...props}
        />
      )}
    </DialogPiece>
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <DialogPiece name="description">
      {(moved) => (
        <AlertDialogPrimitive.Description
          data-slot="alert-dialog-description"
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

function AlertDialogAction({
  className,
  size = 'md',
  ...props
}: React.ComponentProps<typeof Button>) {
  return <Button data-slot="alert-dialog-action" size={size} className={cn(className)} {...props} />
}

function AlertDialogCancel({
  className,
  variant = 'outline',
  size = 'md',
  ...props
}: AlertDialogPrimitive.Close.Props &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <AlertDialogPrimitive.Close
      data-slot="alert-dialog-cancel"
      className={cn(className)}
      render={<Button variant={variant} size={size} />}
      {...props}
    />
  )
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogTitle,
  AlertDialogTrigger,
}
