import * as React from 'react'
import { Avatar as AvatarPrimitive } from '@base-ui/react/avatar'
import { cn } from 'cn'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart } from './ui-part'

type AvatarProps = AvatarPrimitive.Root.Props & { size?: 'default' | 'sm' | 'lg' }

const PIXELS = { sm: 24, default: 32, lg: 40 }

function Avatar(props: AvatarProps) {
  const of = useUiPart('ui.avatar')
  if (!of) return <KettuAvatar {...props} />
  const { size = 'default', className, children, ...rest } = props
  return (
    <ThemedAvatar
      of={of}
      data={{ size: PIXELS[size], kind: 'person' }}
      className={cn(
        'size-8 data-[size=lg]:size-10 data-[size=sm]:size-6',
        typeof className === 'string' && className,
      )}
      picture={children}
      render={<AvatarPrimitive.Root data-size={size} {...rest} />}
      fallback={<KettuAvatar {...props} />}
    />
  )
}

/** An avatar as the theme draws it, for every avatar of Kettu's whatever draws it otherwise. */
function ThemedAvatar({
  of,
  data,
  className,
  picture,
  mark,
  render = <span />,
  fallback,
}: {
  of: ActiveComponent<'ui.avatar'>
  data: ComponentData<'ui.avatar'>
  className?: string
  picture: React.ReactNode
  mark?: React.ReactNode
  render?: React.ReactElement<Record<string, unknown>>
  fallback: React.ReactNode
}) {
  return (
    <Themed
      of={of}
      data={data}
      parts={{
        picture: (
          <span className="group/avatar relative grid size-full place-items-center">{picture}</span>
        ),
        mark,
      }}
      fallback={fallback}
      root={{
        render: React.cloneElement(render, {
          'data-slot': 'avatar',
          'data-kettu-slot': 'avatar',
          'data-kind': data.kind,
          className: cn('relative inline-flex shrink-0 select-none', className),
        }),
      }}
    />
  )
}

function KettuAvatar({ className, size = 'default', ...props }: AvatarProps) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      data-kettu-slot="avatar"
      data-size={size}
      className={cn(
        'group/avatar relative flex size-8 shrink-0 rounded-full select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken data-[size=lg]:size-10 data-[size=sm]:size-6 dark:after:mix-blend-lighten',
        className,
      )}
      {...props}
    />
  )
}

function AvatarImage({ className, ...props }: AvatarPrimitive.Image.Props) {
  return (
    <AvatarPrimitive.Image
      data-slot="avatar-image"
      className={cn('aspect-square size-full rounded-full object-cover', className)}
      {...props}
    />
  )
}

function AvatarFallback({ className, ...props }: AvatarPrimitive.Fallback.Props) {
  return (
    <AvatarPrimitive.Fallback
      data-slot="avatar-fallback"
      className={cn(
        'flex size-full items-center justify-center rounded-full bg-muted text-sm text-muted-foreground group-data-[size=sm]/avatar:text-xs',
        className,
      )}
      {...props}
    />
  )
}

function AvatarBadge({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="avatar-badge"
      className={cn(
        'absolute right-0 bottom-0 z-10 inline-flex items-center justify-center rounded-full bg-primary text-primary-foreground bg-blend-color ring-2 ring-background select-none',
        'group-data-[size=sm]/avatar:size-2 group-data-[size=sm]/avatar:[&>svg]:hidden',
        'group-data-[size=default]/avatar:size-2.5 group-data-[size=default]/avatar:[&>svg]:size-2',
        'group-data-[size=lg]/avatar:size-3 group-data-[size=lg]/avatar:[&>svg]:size-2',
        className,
      )}
      {...props}
    />
  )
}

function AvatarGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="avatar-group"
      className={cn(
        'group/avatar-group flex -space-x-2 *:data-[slot=avatar]:ring-2 *:data-[slot=avatar]:ring-background',
        className,
      )}
      {...props}
    />
  )
}

function AvatarGroupCount({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="avatar-group-count"
      className={cn(
        'relative flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-sm text-muted-foreground ring-2 ring-background in-[[data-slot=avatar-group]:has([data-size=lg])]:size-10 in-[[data-slot=avatar-group]:has([data-size=sm])]:size-6 [--count-glyph:calc(var(--spacing)*4)] in-[[data-slot=avatar-group]:has([data-size=lg])]:[--count-glyph:calc(var(--spacing)*5)] in-[[data-slot=avatar-group]:has([data-size=sm])]:[--count-glyph:calc(var(--spacing)*3)] [&>svg]:size-(--count-glyph)',
        className,
      )}
      {...props}
    />
  )
}

export {
  Avatar,
  AvatarImage,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarBadge,
  ThemedAvatar,
}
