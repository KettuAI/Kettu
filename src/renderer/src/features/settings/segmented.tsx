import type { ReactNode } from 'react'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'

/** affectUI's Segmented Control; defaults to `lg` (32 px) like the selects beside it. */
export function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
  disabled,
  size = 'lg',
  fullWidth,
  className,
}: {
  label: string
  value: T
  options: { value: T; label: string; icon?: ReactNode; disabled?: boolean }[]
  onChange: (value: T) => void
  disabled?: boolean
  size?: 'sm' | 'md' | 'lg'
  fullWidth?: boolean
  className?: string
}) {
  return (
    <SegmentedControl
      size={size}
      variant="tray"
      fullWidth={fullWidth}
      className={className}
      aria-label={label}
      disabled={disabled}
      value={String(value)}
      options={options.map((o) => ({
        value: String(o.value),
        label: o.label,
        icon: o.icon,
        disabled: o.disabled,
      }))}
      onChange={(next) => {
        const picked = options.find((o) => String(o.value) === next)
        if (picked && picked.value !== value) onChange(picked.value)
      }}
    />
  )
}
