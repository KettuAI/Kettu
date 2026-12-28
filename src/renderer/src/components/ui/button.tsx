import { Button as ButtonPrimitive } from '@base-ui/react/button'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'
import { ThemedButton } from './themed-button'
import { useUiPart, wordsOf } from './ui-part'

const SIZES = {
  default:
    'h-(--button-height) gap-1.5 px-3.5 [&_[data-icon=inline-end]]:-mr-0.5 [&_[data-icon=inline-start]]:-ml-0.5',
  xs: "h-(--control-height-sm) gap-1 rounded-md px-2 text-xs in-data-[slot=button-group]:rounded-lg [&_[data-icon=inline-end]]:-mr-0.5 [&_[data-icon=inline-start]]:-ml-0.5 [&_svg:not([class*='size-'])]:size-3",
  sm: "h-(--control-height) gap-1.5 px-2.75 text-control in-data-[slot=button-group]:rounded-lg [&_[data-icon=inline-end]]:-mr-0.75 [&_[data-icon=inline-start]]:-ml-0.75 [&_svg:not([class*='size-'])]:size-3.5",
  lg: 'h-(--control-height-lg) gap-1.5 px-2.5 [&_[data-icon=inline-end]]:-mr-0.5 [&_[data-icon=inline-start]]:-ml-0.5',
  // 28 px, 13 px label, --radius corners: the shared button size for dialog footers.
  md: "h-(--control-height) min-w-14 gap-1.5 rounded-lg px-3 text-ui leading-none [&_[data-icon=inline-end]]:-mr-0.5 [&_[data-icon=inline-start]]:-ml-0.5 [&_svg:not([class*='size-'])]:size-4",
  // Compact inline card/bar action buttons outside dialogs.
  dialog:
    'h-6.5 gap-1.25 rounded-(--button-radius-sm) px-2.25 text-hint [&_[data-icon=inline-end]]:-mr-0.25 [&_[data-icon=inline-start]]:-ml-0.25 [&_svg:not([class*=size-])]:size-3.5',
  compact:
    "h-control gap-1.5 px-2.5 text-control [&_[data-icon=inline-end]]:-mr-0.5 [&_[data-icon=inline-start]]:-ml-0.5 [&_svg:not([class*='size-'])]:size-4",
  // Icon buttons hover on the option tile's corner.
  'icon-compact': "size-(--control-height) rounded-tile [&_svg:not([class*='size-'])]:size-5",
  icon: 'size-(--button-height) rounded-tile',
  'icon-xs':
    "size-(--control-height-sm) rounded-md in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
  // The base variant's 16 px icon in the 24 px box, for a message's quiet actions.
  'icon-message': 'size-(--control-height-sm) rounded-md',
  'icon-sm': 'size-(--control-height) rounded-tile in-data-[slot=button-group]:rounded-lg',
  'icon-lg': 'size-(--control-height-lg) rounded-tile',
}

const variants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-(--button-radius) text-ui font-(weight:--button-font-weight) whitespace-nowrap transition-[color,background-color,border-color,text-decoration-color,box-shadow,opacity,transform,scale] outline-none select-none focus-ring active:not-aria-[haspopup]:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-(image:--primary-gradient) text-(--primary-foreground) shadow-primary hover:bg-(image:--primary-gradient-hover)',
        outline:
          'bg-(--button-outline-bg) text-(--button-outline-fg) shadow-(--button-outline-ring) hover:bg-subtle hover:shadow-outline-hover aria-expanded:bg-accent',
        secondary:
          'bg-(--button-secondary-bg) text-(--button-secondary-fg) hover:bg-(--button-secondary-hover-bg) aria-expanded:bg-(--button-secondary-bg) aria-expanded:text-(--button-secondary-fg)',
        ghost:
          'text-(--button-ghost-fg) hover:bg-(--button-ghost-hover-bg) hover:text-foreground aria-expanded:bg-(--button-ghost-hover-bg) aria-expanded:text-foreground',
        // Confirms a destructive action in a dialog: danger ink on a faint danger wash.
        destructive:
          'bg-(--button-danger-bg) text-(--button-danger-fg) hover:bg-(--button-danger-hover-bg)',
        // Delete and remove in rows and popovers: the surface with a thin red ring.
        'destructive-outline':
          'bg-card text-destructive shadow-destructive-ring hover:shadow-destructive-ring-hover aria-expanded:bg-accent disabled:text-tertiary',
        // Stop for what an agent or a command runs: the error badge's red tint.
        'destructive-tint':
          'bg-danger-tint text-danger shadow-[inset_0_0_0_var(--hairline)_var(--danger-border)] hover:bg-destructive-tint-hover',
        link: 'text-foreground underline decoration-border-strong underline-offset-3 hover:decoration-current',
        quiet:
          'text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground aria-pressed:bg-pressed aria-pressed:text-foreground aria-pressed:shadow-sunk aria-pressed:hover:bg-pressed-hover',
      },
      size: SIZES,
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

type ButtonProps = ButtonPrimitive.Props & VariantProps<typeof variants>

function Button(props: ButtonProps) {
  const of = useUiPart('ui.button')
  if (!of) return <KettuButton {...props} />
  const { className, variant, size, children, ...rest } = props
  return (
    <ThemedButton
      of={of}
      data={{
        variant: VARIANT[variant ?? 'default'],
        size: HEIGHT[size ?? 'default'],
        label: wordsOf(children),
        iconOnly: size?.startsWith('icon') ?? false,
        danger:
          (variant ?? '').startsWith('destructive') ||
          (typeof className === 'string' && /\btext-(?:danger|destructive)\b/.test(className)),
        disabled: props.disabled ?? false,
        // The page shows its own spinner among what is in the button.
        busy: false,
        on: isOn(props['aria-pressed']),
        open: isOn(props['aria-expanded']),
      }}
      sizing={SIZES[size ?? 'default']}
      className={typeof className === 'string' ? className : undefined}
      render={<ButtonPrimitive {...rest} />}
      fallback={<KettuButton {...props} />}
    >
      {children}
    </ThemedButton>
  )
}

/** The variants and sizes by the names a theme knows them by. */
const VARIANT = {
  default: 'primary',
  outline: 'outline',
  secondary: 'secondary',
  ghost: 'ghost',
  destructive: 'danger',
  'destructive-outline': 'danger-outline',
  'destructive-tint': 'danger-tint',
  link: 'link',
  quiet: 'quiet',
} as const
const HEIGHT = {
  default: 'md',
  xs: 'xs',
  sm: 'sm',
  lg: 'lg',
  md: 'sm',
  dialog: 'sm',
  compact: 'sm',
  'icon-compact': 'sm',
  icon: 'md',
  'icon-xs': 'xs',
  'icon-message': 'xs',
  'icon-sm': 'sm',
  'icon-lg': 'lg',
} as const

const isOn = (value: unknown): boolean | undefined =>
  value === undefined || value === null ? undefined : value === true || value === 'true'

function KettuButton({ className, variant = 'default', size = 'default', ...props }: ButtonProps) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-kettu-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
}

function buttonVariants({
  className,
  ...props
}: VariantProps<typeof variants> & { className?: string } = {}): string {
  return cn(variants({ ...props, className }))
}

export { Button, buttonVariants }
