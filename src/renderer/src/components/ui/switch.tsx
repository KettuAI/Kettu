import { cloneElement, type ReactElement, type ReactNode } from 'react'
import { Switch as SwitchPrimitive } from '@base-ui/react/switch'
import { cn } from 'cn'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart } from './ui-part'

type SwitchProps = SwitchPrimitive.Root.Props & { size?: 'sm' | 'md' | 'default' }

const SIZE = {
  sm: 'h-[calc(var(--switch-height)*0.8)] w-[calc(var(--switch-width)*13/16)] rounded-[max(0px,calc(var(--switch-radius)*5/6))]',
  md: 'h-(--switch-height) w-(--switch-width) rounded-(--switch-radius)',
}

/**
 * 应用壳层风格的柔和圆角开关（开启态为蓝色）：`default` / `md` 为 32 × 20（设置与列表行），
 * `sm` 为 26 × 16（菜单内部）。轨道通过透明 2px 边框承载留白，滑块按内容区高度保持 1:1
 * 正方形，确保在 125% / 175% 等非整数 DPI 缩放下四边对称且不随纵坐标相位上下跳动。
 */
function Switch(props: SwitchProps) {
  const of = useUiPart('ui.switch')
  if (!of) return <KettuSwitch {...props} />
  return (
    <ThemedSwitch
      of={of}
      checked={props.checked ?? false}
      disabled={props.disabled}
      size={props.size === 'sm' ? 'sm' : 'md'}
      className={props.className}
      render={<SwitchPrimitive.Root {...props} />}
      fallback={<KettuSwitch {...props} />}
    />
  )
}

/** A switch as the theme draws it, for every switch of Kettu's whatever draws it otherwise. */
function ThemedSwitch({
  of,
  checked,
  disabled = false,
  size = 'md',
  className,
  render,
  fallback,
}: {
  of: ActiveComponent<'ui.switch'>
  checked: boolean
  disabled?: boolean
  size?: 'sm' | 'md'
  className?: SwitchProps['className']
  /** The switch itself. */
  render: ReactElement<Record<string, unknown>>
  fallback: ReactNode
}) {
  return (
    <Themed
      of={of}
      data={{ checked, disabled, size }}
      fallback={fallback}
      root={{
        render: cloneElement(render, {
          'data-slot': 'switch',
          'data-kettu-slot': 'switch',
          'data-size': size,
          className: cn(
            'relative inline-flex shrink-0 p-0 outline-none focus-ring after:absolute after:-inset-x-3.5 after:-inset-y-2.5',
            SIZE[size],
            typeof className === 'string' && className,
          ),
        }),
      }}
    />
  )
}

function KettuSwitch({ className, size = 'default', ...props }: SwitchProps) {
  const isSm = size === 'sm'
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-kettu-slot="switch"
      data-size={size}
      className={cn(
        'peer group/switch relative inline-flex shrink-0 border-2 border-transparent bg-clip-border p-0 transition-colors duration-(--duration-base) outline-none focus-ring after:absolute after:-inset-x-3.5 after:-inset-y-2.5 aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-checked:bg-(--shell-switch-on) data-unchecked:bg-(--switch-off) data-disabled:cursor-not-allowed data-disabled:opacity-45 motion-reduce:transition-none',
        SIZE[isSm ? 'sm' : 'md'],
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        data-kettu-slot="switch-thumb"
        className={cn(
          'pointer-events-none absolute top-0 left-0 block aspect-square h-full w-auto bg-switch-thumb shadow-thumb duration-(--duration-slow) ease-standard transition-[left,translate] data-unchecked:left-0 data-unchecked:translate-x-0 data-checked:left-full data-checked:-translate-x-full motion-reduce:transition-none',
          isSm
            ? 'rounded-[max(0px,calc(var(--switch-thumb-radius)*7/9))]'
            : 'rounded-(--switch-thumb-radius)',
        )}
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch, ThemedSwitch }
