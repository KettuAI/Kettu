import { useContext, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  CircleIcon,
  Copy01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { stateOf, withoutMark, type CardState } from '@shared/reply-cards'
import { copyOrTell } from '@renderer/lib/clipboard'
import { cn } from '@renderer/lib/utils'
import { WritingContext } from '../markdown/live'
import { InlineCode, Link } from '../markdown/markdown-impl'
import { px } from './measure'

export function Icon({
  icon,
  size = 16,
  className,
}: {
  icon: IconSvgElement
  size?: number
  className?: string
}) {
  return (
    <HugeiconsIcon
      icon={icon}
      strokeWidth={1.9}
      aria-hidden
      className={cn('rc-icon', className)}
      style={{ width: px(size), height: px(size) }}
    />
  )
}

const INLINE =
  /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)<>\]，。；、]+[^\s)<>\]，。；、.,;:!?])/g

/** A cell's inline Markdown: code, bold and links, as a reply draws them. */
export function CardText({ children }: { children: string }) {
  const nodes = useMemo(() => {
    const parts: ReactNode[] = []
    let from = 0
    for (const match of children.matchAll(INLINE)) {
      const [whole, code, bold, label, href, bare] = match
      if (match.index > from) parts.push(children.slice(from, match.index))
      const key = match.index
      if (code !== undefined) parts.push(<InlineCode key={key}>{code}</InlineCode>)
      else if (bold !== undefined) parts.push(<b key={key}>{bold}</b>)
      else if (href !== undefined) {
        parts.push(
          <Link key={key} href={href}>
            {label}
          </Link>,
        )
      } else {
        parts.push(
          <Link key={key} href={bare!}>
            {bare}
          </Link>,
        )
      }
      from = key + whole.length
    }
    if (from < children.length) parts.push(children.slice(from))
    return parts
  }, [children])
  return nodes
}

// A ring with a dot in it: under way, and at rest. The dot is stroked too, which makes it 8 wide.
const RunIcon: IconSvgElement = [
  ['circle', { cx: '12', cy: '12', r: '10', stroke: 'currentColor', key: '0' }],
  [
    'circle',
    { cx: '12', cy: '12', r: '3.05', fill: 'currentColor', stroke: 'currentColor', key: '1' },
  ],
]

const STATE_ICON: Record<CardState, IconSvgElement> = {
  ok: CheckmarkCircle02Icon,
  bad: CancelCircleIcon,
  warn: Alert02Icon,
  wait: CircleIcon,
  run: RunIcon,
}

/** What is under way turns while the reply is written and rests once it is over. */
export function StateIcon({ state, size = 15 }: { state: CardState; size?: number }) {
  const writing = useContext(WritingContext)
  if (state === 'run' && writing) return <span className="rc-spin" aria-hidden />
  return (
    <span className="rc-state-icon" data-state={state}>
      <Icon icon={STATE_ICON[state]} size={size} />
    </span>
  )
}

/** A cell that names a state, with its icon; any other cell as text. */
export function StateCell({ text }: { text: string }) {
  const state = stateOf(text)
  if (!state) return <CardText>{text}</CardText>
  return (
    <span className="rc-state">
      <StateIcon state={state} />
      <span>{withoutMark(text)}</span>
    </span>
  )
}

/** A bar where something is still to come. */
export function Wait({
  width,
  height,
  className,
}: {
  width: string
  height?: number
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn('rc-wait', className)}
      style={{ width, height: height === undefined ? undefined : px(height) }}
    />
  )
}

const WAIT_WIDTHS = ['62%', '48%', '71%', '40%']

/** The rows still to come, which hold their place so the card does not jump as they arrive. */
export function WaitRows({ count, height = 34 }: { count: number; height?: number }) {
  if (count < 1) return null
  return Array.from({ length: count }, (_, i) => (
    <div key={i} className="rc-wait-row" style={{ height: px(height) }}>
      <Wait width={WAIT_WIDTHS[i % WAIT_WIDTHS.length]!} />
    </div>
  ))
}

/** Opens and closes the rest of a list. */
export function More({
  open,
  more,
  onToggle,
}: {
  open: boolean
  more: string
  onToggle: () => void
}) {
  const { t } = useTranslation('session')
  return (
    <button type="button" className="rc-more" aria-expanded={open} onClick={onToggle}>
      {open ? t('cards.less') : more}
      <Icon icon={ArrowDown01Icon} size={13} />
    </button>
  )
}

export function Pill({ children }: { children: ReactNode }) {
  return <em className="rc-pill">{children}</em>
}

/** The row under a card that waits for the user: a hint, then what they can press. */
export function CardFooter({ hint, children }: { hint?: ReactNode; children: ReactNode }) {
  return (
    <footer className="rc-foot">
      <span className="rc-foot-hint">{hint}</span>
      {children}
    </footer>
  )
}

export function CardButton({
  quiet = false,
  className,
  ...props
}: ComponentProps<'button'> & { quiet?: boolean }) {
  return (
    <button
      type="button"
      data-quiet={quiet || undefined}
      className={cn('rc-button', className)}
      {...props}
    />
  )
}

/** Copies a value and shows a tick for a moment. */
export function CopyValue({
  value,
  label,
  size = 13,
}: {
  value: string
  label: string
  size?: number
}) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="rc-copy"
      aria-label={label}
      data-copied={copied || undefined}
      onClick={() =>
        void copyOrTell(value, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }
    >
      <Icon icon={copied ? Tick02Icon : Copy01Icon} size={size} />
    </button>
  )
}
