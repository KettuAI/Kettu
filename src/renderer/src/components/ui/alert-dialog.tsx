'use client'

import * as React from 'react'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { cn } from 'cn'

import { Button } from '@renderer/components/ui/button'
import {
  ProtectedDialogContext,
  ProtectedHostModeContext,
  ProtectedPortalContext,
  useProtectedDialogState,
  useProtectedOverlayContainer,
} from '@renderer/components/ui/protected-surface'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'

function AlertDialog({
  open,
  defaultOpen,
  onOpenChange,
  surface = 'confirm',
  ...props
}: AlertDialogPrimitive.Root.Props & {
  /** Trust category reported on the isolated shadow host. */
  surface?: ProtectedSurfaceKind
}) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { modal: true })
  const state = React.useMemo(
    () => ({ open: ctrl.open, protected: true, surface }),
    [ctrl.open, surface],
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

function AlertDialogPortal({ container, children, ...props }: AlertDialogPrimitive.Portal.Props) {
  const dialogState = useProtectedDialogState()
  const useProtected = container === undefined
  const overlay = useProtectedOverlayContainer(
    useProtected,
    dialogState?.open ?? true,
    dialogState?.surface ?? 'confirm',
  )
  if (useProtected) {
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
  return (
    <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" container={container} {...props}>
      {children}
    </AlertDialogPrimitive.Portal>
  )
}

// No drag region: the desk under it would take the click that closes the overlay.
function AlertDialogOverlay({ className, ...props }: AlertDialogPrimitive.Backdrop.Props) {
  return (
    <AlertDialogPrimitive.Backdrop
      data-slot="alert-dialog-overlay"
      className={cn(
        'app-region-no-drag fixed inset-0 isolate z-50 bg-(--shell-scrim) duration-(--duration-fast) ease-standard data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogContent({
  className,
  size = 'default',
  ...props
}: AlertDialogPrimitive.Popup.Props & {
  size?: 'default' | 'sm'
}) {
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay />
      <AlertDialogPrimitive.Popup
        data-slot="alert-dialog-content"
        data-overlay-layer=""
        data-size={size}
        className={cn(
          'group/alert-dialog-content fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 grid-cols-1 gap-3 overflow-x-hidden overflow-y-auto rounded-xl bg-(--shell-card) p-4 text-(--shell-ink) shadow-(--shell-dialog-shadow) duration-(--duration-fast) ease-standard outline-none data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        {...props}
      />
    </AlertDialogPortal>
  )
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        'grid min-w-0 shrink-0 grid-cols-1 grid-rows-[auto_1fr] place-items-center gap-1.5 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-4 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-cols-[auto_minmax(0,1fr)] sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]',
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        'flex min-w-0 shrink-0 flex-col-reverse gap-1.5 pt-1 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:flex-wrap sm:justify-end',
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogMedia({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-media"
      className={cn(
        "mb-2 inline-flex size-10 items-center justify-center rounded-md bg-muted sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([class*='size-'])]:size-6",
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
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn(
        'min-w-0 max-w-full text-row font-medium wrap-anywhere text-(--shell-ink) sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2',
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn(
        'min-w-0 max-w-full text-hint text-pretty wrap-anywhere text-(--shell-muted) *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  )
}

function AlertDialogAction({
  className,
  size = 'dialog',
  ...props
}: React.ComponentProps<typeof Button>) {
  return <Button data-slot="alert-dialog-action" size={size} className={cn(className)} {...props} />
}

function AlertDialogCancel({
  className,
  variant = 'outline',
  size = 'dialog',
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
