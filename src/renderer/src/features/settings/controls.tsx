import type { ModelOrigin } from '@shared/provider-model-display'
import {
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  Copy01Icon,
  FolderOpenIcon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button, css as buttonCss, type ButtonProps } from '@renderer/components/affect/button'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { ThemedBadge } from '@renderer/components/ui/badge'
import { Bar } from '@renderer/components/ui/bar'
import { ThemedSwitch } from '@renderer/components/ui/switch'
import { ThemedLabelButton } from '@renderer/components/ui/themed-button'
import { SheetInput } from '@renderer/components/ui/themed-field'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useUiPart } from '@renderer/components/ui/ui-part'
import { ModelParts } from '@renderer/features/agents/model-words'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage, reloadAppWindow } from '@renderer/lib/host'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { LIMIT_TEXT, type LimitLevel } from '@renderer/lib/plan-limit'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { LoadingDots } from './loading'

export { LoadingDots, Skel, type SkelShape } from './loading'
export { Segmented } from './segmented'

/** A field's label above it, as the Cloudflare account and a custom proxy take them. */
export const FIELD_LABEL = 'k-field'

export function ControlError({ error, wrap }: { error: string | null; wrap?: boolean }) {
  if (!error) return null
  return (
    <span role="alert" className="k-error" data-wrap={wrap || undefined} title={error}>
      {error}
    </span>
  )
}

/**
 * In-place recovery notice shown when main revoked this window's IPC access: reassures the user
 * that running background tasks are unaffected and optionally offers a primary Reload window CTA.
 */
export function WindowRevokedNotice({
  showAction = true,
  className,
}: {
  showAction?: boolean
  className?: string
}) {
  const { t } = useTranslation('common')
  return (
    <div className={cn('k-alert', className)} data-tone="red" role="alert">
      <Icon icon={Alert02Icon} size={18} />
      <span className="k-alert__body">
        <b>{t('errors.windowRevokedTitle')}</b>
        <small>{t('errors.windowRevokedHint')}</small>
      </span>
      {showAction && (
        <SetButton
          variant="primary"
          size="sm"
          className="shrink-0"
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={reloadAppWindow}
        >
          {t('errors.reloadWindow')}
        </SetButton>
      )}
    </div>
  )
}

const SECURITY_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-settings-security', css: securityCss },
]

const BUTTON_STYLES: readonly PersistentStyleSheet[] = [{ id: 'ui-button-clean', css: buttonCss }]

/** The settings' own sheet, for a control drawn outside the Settings modal, as in the thread. */
function SecurityStyles() {
  usePersistentStyles(SECURITY_STYLES)
  return null
}

/** A switch as affectUI's settings draw it: the blue square one. */
export function SettingSwitch({
  label,
  checked,
  onChange,
  disabled,
  tabIndex,
  alone = false,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  tabIndex?: number
  /** Keeps a press from what the switch stands on, such as a row that opens something. */
  alone?: boolean
}) {
  const themed = useUiPart('ui.switch')
  const control = {
    type: 'button',
    role: 'switch',
    'data-kettu-slot': 'switch',
    'aria-checked': checked,
    'aria-label': label,
    disabled,
    tabIndex,
    onClick: (event: MouseEvent) => {
      if (alone) event.stopPropagation()
      onChange(!checked)
    },
  } as const
  const drawn = (
    <>
      <SecurityStyles />
      <button {...control} className="ui-ss-switch" />
    </>
  )
  if (!themed) return drawn
  return (
    <ThemedSwitch
      of={themed}
      checked={checked}
      disabled={disabled}
      render={<button {...control} data-checked={checked ? '' : undefined} />}
      fallback={drawn}
    />
  )
}

/** A row's button: affectUI's 28 px Button, white with a hairline unless `variant` says otherwise. */
export function SetButton({ variant = 'secondary', size = 'md', ...props }: ButtonProps) {
  return <Button variant={variant} size={size} {...props} />
}

/** 以设置行按钮样式渲染的外部跳转链接（affectUI 的 Button 不直接提供链接形态）。 */
export function LinkButton({
  href,
  icon,
  variant = 'secondary',
  size = 'md',
  children,
}: {
  href: string
  icon?: ReactNode
  variant?: ButtonProps['variant']
  size?: ButtonProps['size']
  children: ReactNode
}) {
  usePersistentStyles(BUTTON_STYLES)
  const themed = useUiPart('ui.button')
  const link = { href, target: '_blank', rel: 'noreferrer' }
  const drawn = (
    <a
      {...link}
      className="ui-buttonc"
      data-variant={variant}
      data-size={size}
      data-icon-left={icon ? '' : undefined}
    >
      {icon && (
        <span className="ui-buttonc__icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="ui-buttonc__label">{children}</span>
    </a>
  )
  if (!themed) return drawn
  return (
    <ThemedLabelButton
      of={themed}
      variant={variant === 'secondary' ? 'outline' : variant === 'destructive' ? 'danger' : variant}
      size={size}
      icon={icon}
      className="ui-buttonc"
      render={<a {...link} />}
      fallback={drawn}
    >
      {children}
    </ThemedLabelButton>
  )
}

/** A destructive action, in red on a red hairline, as the settings' danger zone draws it. */
export function DangerButton({
  busy,
  className,
  children,
  disabled,
  ...props
}: ComponentProps<'button'> & { busy?: boolean }) {
  const themed = useUiPart('ui.button')
  const control = {
    type: 'button',
    'aria-busy': busy || undefined,
    disabled: disabled || busy,
    ...props,
  } as const
  const mark = busy && <LoadingDots decorative className="size-3 text-current" />
  const drawn = (
    <button {...control} className={cn('ui-sg-danger', className)}>
      {mark}
      {children}
    </button>
  )
  if (!themed) return drawn
  return (
    <ThemedLabelButton
      of={themed}
      variant="danger-outline"
      busy={busy}
      className={className}
      render={<button {...control} />}
      fallback={drawn}
    >
      {children}
    </ThemedLabelButton>
  )
}

/** A state as a quiet badge: gray, green when fine, blue for primary/recommended, amber for warning. */
export function Pill({
  tone = 'neutral',
  className,
  title,
  children,
}: {
  /** An error takes its red from the class it is given. */
  tone?: 'neutral' | 'attention' | 'success' | 'warning' | 'error' | 'primary'
  className?: string
  title?: string
  children: ReactNode
}) {
  const dataTone =
    tone === 'success'
      ? 'ok'
      : tone === 'primary'
        ? 'primary'
        : tone === 'neutral' || tone === 'error'
          ? undefined
          : 'warn'
  const themed = useUiPart('ui.badge')
  const drawn = (
    <span
      data-kettu-slot="badge"
      className={cn('ui-ss-badge', className)}
      data-tone={dataTone}
      title={title}
    >
      {children}
    </span>
  )
  if (!themed) return drawn
  return (
    <ThemedBadge of={themed} tone={tone} className={className} fallback={drawn} props={{ title }}>
      {children}
    </ThemedBadge>
  )
}

/** A plan limit or a download as a 4 px bar and its percent, in the plan limits' level colors. */
export function Meter({
  value,
  label,
  level = 'ok',
  text,
  long,
}: {
  /** 0 to 100. */
  value: number
  /** The accessible name of the bar. */
  label: string
  level?: LimitLevel
  /** The percent as shown; the rounded value otherwise. */
  text?: string
  long?: boolean
}) {
  return (
    <span className="k-meter">
      <Bar
        className={cn('k-meter__bar', long && 'k-meter__bar--long')}
        value={value}
        level={level === 'ok' ? undefined : level}
        label={label}
      />
      <span className={cn('k-num k-meter__value', level !== 'ok' && LIMIT_TEXT[level])}>
        {text ?? `${Math.round(value)}%`}
      </span>
    </span>
  )
}

/**
 * A command as it runs, in the code face on the settings' gray, which can be copied. `wrap` shows
 * all of it, for one that a button beside it runs.
 */
export function CommandLine({
  command,
  label,
  wrap = false,
}: {
  command: string
  label?: string
  wrap?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <span className={cn('k-cmd', wrap && 'k-cmd--wrap')}>
      <code data-selectable="" title={command}>
        {command}
      </code>
      <CopyAction text={command} label={label ?? t('actions.copyCommand')} />
    </span>
  )
}

/** A field in a row, in the settings' look. */
export function SetInput({ className, ...props }: ComponentProps<'input'>) {
  return <SheetInput className={cn('k-input', className)} {...props} />
}

function isComposingInput(event: Event): boolean {
  return 'isComposing' in event && Boolean((event as InputEvent).isComposing)
}

/** A search field as the settings screens draw one; Esc clears it, then leaves it. */
export function FindField({
  value,
  onChange,
  label,
  clearLabel,
  inputRef,
  className,
  autoFocus,
  deferComposing = false,
}: {
  value: string
  onChange: (value: string) => void
  /** The placeholder and the field's name. */
  label: string
  clearLabel: string
  inputRef?: RefObject<HTMLInputElement | null>
  className?: string
  autoFocus?: boolean
  /** Keeps IME preedit local to the input until compositionend so callers filter only committed text. */
  deferComposing?: boolean
}) {
  const fallbackRef = useRef<HTMLInputElement>(null)
  const ref = inputRef ?? fallbackRef
  const composingRef = useRef(false)
  const [draft, setDraft] = useState(value)
  const [prevValue, setPrevValue] = useState(value)
  if (prevValue !== value) {
    setPrevValue(value)
    setDraft(value)
  }
  const shown = deferComposing ? draft : value

  return (
    <label className={cn('ui-sm-search k-find', className)}>
      <Icon icon={Search01Icon} size={14} />
      <input
        ref={ref}
        type="text"
        data-kettu-slot="input"
        value={shown}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        placeholder={label}
        aria-label={label}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false
          if (!deferComposing) return
          const next = event.currentTarget.value
          setDraft(next)
          onChange(next)
        }}
        onChange={(event) => {
          const next = event.target.value
          if (deferComposing) {
            setDraft(next)
            if (composingRef.current || isComposingInput(event.nativeEvent)) return
          }
          onChange(next)
        }}
        onKeyDown={(event) => {
          if (
            event.key !== 'Escape' ||
            event.nativeEvent.isComposing ||
            composingRef.current ||
            event.keyCode === 229
          ) {
            return
          }
          event.stopPropagation()
          if (shown) {
            if (deferComposing) setDraft('')
            onChange('')
          } else {
            event.currentTarget.blur()
          }
        }}
      />
      {shown && (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => {
            composingRef.current = false
            if (deferComposing) setDraft('')
            onChange('')
            ref.current?.focus()
          }}
        >
          <Icon icon={Cancel01Icon} size={10} />
        </button>
      )}
    </label>
  )
}

/** A choice from a list on the shell's menu, framed as a field, 210 px wide unless `className` says otherwise. */
export function SettingSelect<T extends string>({
  label,
  value,
  options,
  selected,
  onChange,
  disabled,
  placeholder,
  className,
  fullWidth,
  align,
}: {
  label: string
  value: T
  options: {
    value: T
    label: string
    icon?: ReactNode
    /** Quiet inline badge shown next to the chosen value on the trigger (such as a version). */
    meta?: string
    /** Where a model comes from, beside the chosen value on the trigger. */
    from?: ModelOrigin
    hint?: string
    divider?: boolean
    disabled?: boolean
    /** Red, for a choice that removes a safeguard, as Full access does. */
    danger?: boolean
  }[]
  /** Trigger display fallback when `value` is intentionally omitted from selectable `options`. */
  selected?: {
    label: string
    icon?: ReactNode
    meta?: string
    danger?: boolean
  }
  onChange: (value: T) => void
  disabled?: boolean
  /** 当前值未匹配到任何选项时展示的占位提示文案。 */
  placeholder?: string
  className?: string
  /** Matches the popover menu width to the full-width trigger and aligns it to the start edge. */
  fullWidth?: boolean
  /** 弹出菜单相对触发器的对齐边，默认满宽时左对齐、其余场景右对齐。 */
  align?: 'start' | 'end'
}) {
  const chosen = options.find((o) => o.value === value)
  const shown = chosen ?? selected
  const from = chosen?.from
  const isPlaceholder = !shown && Boolean(placeholder)
  const isFull = fullWidth || !!className?.split(/\s+/).includes('k-select--full')
  return (
    <>
      <Dropdown
        align={align ?? (isFull ? 'start' : 'end')}
        className={isFull ? 'k-select-anchor--full' : undefined}
        items={options.map((o) => ({
          label: o.label,
          logo: o.icon,
          description: o.hint,
          divider: o.divider,
          checked: o.value === value,
          danger: o.danger,
          disabled: o.disabled,
          onSelect: () => {
            if (o.value !== value) onChange(o.value)
          },
        }))}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            data-kettu-slot="select"
            className={cn('ui-ss-select k-select', isFull && 'k-select--full', className)}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={disabled}
            onClick={toggle}
          >
            <SelectFace
              mark={shown?.icon}
              {...(from ? { from } : {})}
              value={shown?.label ?? placeholder ?? ''}
              meta={shown?.meta}
              danger={shown?.danger}
              placeholder={isPlaceholder}
              chevrons={isFull}
            />
          </button>
        )}
      />
    </>
  )
}

/**
 * What SettingSelect's field shows: a mark, the value and the arrow, for the `ui-ss-select
 * k-select` trigger of a menu SettingSelect cannot draw, such as one with submenus.
 */
export function SelectFace({
  mark,
  value,
  effort,
  from,
  title,
  meta,
  danger,
  placeholder,
  chevrons,
}: {
  mark?: ReactNode
  value: string
  /** The effort and the origin of a model, beside its name as the user arranged them. */
  effort?: string | null | undefined
  from?: ModelOrigin | null | undefined
  /** The whole of it, for a field too narrow to show both. */
  title?: string
  meta?: string
  danger?: boolean
  /** 仅展示未选占位提示文案时使用较浅文字色。 */
  placeholder?: boolean
  /** Double up/down arrows for full-width dialog selects. */
  chevrons?: boolean
}) {
  return (
    <>
      <SecurityStyles />
      {mark && (
        <span className="k-select__lead" data-danger={danger || undefined}>
          {mark}
        </span>
      )}
      <ModelParts
        model={
          <span
            title={title}
            className={cn(
              'k-select__value',
              danger && 'text-danger',
              placeholder && 'k-select__value--placeholder',
            )}
          >
            {value}
          </span>
        }
        effort={effort && <span className="k-select__effort">{effort}</span>}
        origin={from}
        title={title}
      />
      {meta && <span className="k-select__meta">{meta}</span>}
      <Icon icon={chevrons ? UnfoldMoreIcon : ArrowDown01Icon} size={14} />
    </>
  )
}

/**
 * An icon-only quiet button, named by its tooltip and its accessible name. `danger` turns it red
 * on hover only, for a delete that every row of a list carries.
 */
export function IconAction({
  label,
  icon,
  size = 'md',
  className,
  onClick,
  disabled,
  busy,
  danger,
  ref,
}: {
  label: string
  icon: IconSvgElement
  size?: ButtonProps['size']
  className?: string
  onClick: () => void
  disabled?: boolean
  busy?: boolean
  danger?: boolean
  ref?: Ref<HTMLButtonElement>
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={ref}
            variant="ghost"
            size={size}
            className={cn(danger && 'k-danger-icon', className) || undefined}
            aria-label={label}
            loading={busy}
            disabled={disabled}
            onClick={onClick}
            icon={<Icon icon={icon} size={size === 'sm' ? 12 : 14} />}
          />
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Copies `text`; the icon turns into a check for a moment, which is the confirmation. */
export function CopyAction({ text, label }: { text: string | (() => string); label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <IconAction
      label={label}
      icon={copied ? Tick02Icon : Copy01Icon}
      onClick={() => {
        void copyOrTell(typeof text === 'function' ? text() : text, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    />
  )
}

/**
 * Shows a file or folder in the platform's file manager. Neither a browser nor this computer can
 * show another host's files, and the copy action beside it already gives the path, so it shows
 * nothing there.
 */
export function RevealAction({ path }: { path: string }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [error, setError] = useState<string | null>(null)
  if (isWeb || hostId !== null) return null
  return (
    <>
      <ControlError error={error} />
      <IconAction
        label={t('agents.showIn', { name: fileManagerName() })}
        icon={FolderOpenIcon}
        onClick={() => {
          setError(null)
          window.kettu.shell.showItem(path).catch((e: unknown) => setError(errorMessage(e)))
        }}
      />
    </>
  )
}

/** Show in Finder as a row's button, with the folder's icon. */
export function RevealButton({ path }: { path: string; outline?: boolean }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [error, setError] = useState<string | null>(null)
  if (isWeb || hostId !== null) return null
  return (
    <>
      <ControlError error={error} />
      <SetButton
        icon={<Icon icon={FolderOpenIcon} size={14} />}
        onClick={() => {
          setError(null)
          window.kettu.shell.showItem(path).catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {t('agents.showIn', { name: fileManagerName() })}
      </SetButton>
    </>
  )
}

/**
 * A path as a location, in the interface font: folders quiet, slashes quieter, the last part in
 * the label's weight. Too long, the folders truncate first, from their start, so the name and the
 * folders nearest it stay; it shows in full in its title. The separator before the name goes with
 * the folders, so a name whose folders are cut away entirely does not read as a root path.
 */
export function PathText({ path, missing }: { path: string; missing?: boolean }) {
  const parts = path.split(/(?<=.)[/\\]/)
  const separator = path.includes('\\') && !path.includes('/') ? '\\' : '/'
  const name = parts.pop() ?? ''
  const slash = <span>{separator}</span>
  return (
    <span
      title={path}
      data-selectable=""
      className="k-path flex min-w-0 text-xs leading-normal whitespace-nowrap"
    >
      {parts.length > 0 && (
        // Right to left puts the ellipsis at the start; the marks keep the slashes in place.
        <span className="min-w-0 truncate [direction:rtl]">
          {'‎'}
          {parts.map((part, i) => (
            <span key={i}>
              {part}
              {slash}
            </span>
          ))}
          {'‎'}
        </span>
      )}
      <span className={cn('max-w-full shrink-0 truncate', !missing && 'k-path__name')}>{name}</span>
    </span>
  )
}

const MIDDLE_PATH_TAIL_CHARS = 10

function splitMiddlePath(value: string, tailChars = MIDDLE_PATH_TAIL_CHARS): [string, string] {
  const chars = Array.from(value)
  if (tailChars <= 0 || chars.length <= tailChars + 1) return [value, '']
  const splitAt = chars.length - tailChars
  return [chars.slice(0, splitAt).join(''), chars.slice(splitAt).join('')]
}

/**
 * Single-line path or filename that stays inside its container, truncates in the middle so the
 * end of the filename stays visible, and shows the full path on hover.
 */
export function MiddlePath({
  path,
  title = path,
  as = 'span',
  className,
  tailChars = MIDDLE_PATH_TAIL_CHARS,
}: {
  path: string
  title?: string
  as?: 'span' | 'code'
  className?: string
  tailChars?: number
}) {
  const [head, tail] = splitMiddlePath(path, tailChars)
  const Tag = as
  return (
    <Tag title={title} data-selectable="" className={cn('k-mid-path', className)}>
      <span className="k-mid-path__head">{head}</span>
      {tail && <span className="k-mid-path__tail">{tail}</span>}
    </Tag>
  )
}

// The padding holds the blur's soft edge, so nothing paints past the box; a shown value keeps it.
const MASK_BOX = 'inline-block rounded-full px-1.5 whitespace-nowrap'

/**
 * Account details behind a mask while Settings > Agents hides them: eight dots behind a blur,
 * the same width whatever the value, and the value itself withheld from the accessibility tree
 * and from copying. Clicking the mask shows that one value until it is clicked again; the setting
 * itself stays on. `revealable` is false where the show button cannot sit, as inside a menu item.
 */
export function Masked({
  children,
  revealable = true,
}: {
  children: string
  revealable?: boolean
}) {
  const { t } = useTranslation('settings')
  const hidden = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const [revealed, setRevealed] = useState(false)
  // Hiding accounts again masks every value, including one shown by a click.
  const [hiddenBefore, setHiddenBefore] = useState(hidden)
  if (hidden !== hiddenBefore) {
    setHiddenBefore(hidden)
    setRevealed(false)
  }
  if (!hidden) return <span data-selectable="">{children}</span>
  const dots = (
    <span aria-hidden className="inline-block tracking-tighter blur-mask select-none">
      {'•'.repeat(8)}
    </span>
  )
  if (!revealable)
    return (
      <span data-slot="masked" className={MASK_BOX}>
        {dots}
      </span>
    )
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="masked"
            aria-pressed={revealed}
            aria-label={revealed ? undefined : t('agents.hidden')}
            onClick={() => setRevealed((shown) => !shown)}
            className={cn(
              MASK_BOX,
              'pointer-events-auto outline-none transition-colors duration-(--duration-fast) hover:bg-hover focus-visible:shadow-[inset_0_0_0_2px_var(--focus)]',
            )}
          />
        }
      >
        {revealed ? (
          <span className="inline-block animate-in blur-in-xs fade-in-50 ease-out-quart animation-duration-(--duration-base) motion-reduce:animate-none">
            {children}
          </span>
        ) : (
          dots
        )}
      </TooltipTrigger>
      <TooltipContent>{t(revealed ? 'agents.maskAccount' : 'agents.revealAccount')}</TooltipContent>
    </Tooltip>
  )
}
