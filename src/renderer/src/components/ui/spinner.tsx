import { memo } from 'react'
import { cn } from 'cn'
import { useTranslation } from 'react-i18next'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart } from './ui-part'
import { FILL, Turning } from './turning'

/** What loads or is sent: affectUI's own spinner, a faint ring with a quarter arc turning on it. */
function Spinner(props: React.ComponentProps<'svg'>) {
  const of = useUiPart('ui.spinner')
  if (!of) return <ArcSpinner {...props} />
  // What is set on the drawing goes on the element around the theme's.
  return <ThemedSpinner of={of} look="wait" {...(props as React.ComponentProps<'span'>)} />
}

function ArcSpinner({ className, ...props }: React.ComponentProps<'svg'>) {
  const { t } = useTranslation('common')
  return (
    <svg
      data-slot="spinner"
      role="status"
      aria-label={t('loading')}
      width={24}
      height={24}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      className={cn('size-4', className)}
      {...props}
    >
      <Turning>
        <svg viewBox="0 0 24 24" style={FILL}>
          <circle cx="12" cy="12" r="9" opacity={0.2} />
          <path d="M12 3a9 9 0 0 1 9 9" />
        </svg>
      </Turning>
    </svg>
  )
}

/** A faint full ring with a quarter arc turning on it: a run in progress, as status marks draw it. */
function RingSpinner(props: React.ComponentProps<'span'>) {
  const of = useUiPart('ui.spinner')
  return of ? <ThemedSpinner of={of} look="work" {...props} /> : <TurningRing {...props} />
}

const ThemedSpinner = memo(function ThemedSpinner({
  of,
  look,
  className,
  ...props
}: React.ComponentProps<'span'> & { of: ActiveComponent<'ui.spinner'>; look: 'work' | 'wait' }) {
  const { t } = useTranslation('common')
  // A border on Kettu's ring is its line, and here it would be a box around the template.
  const place = className?.replace(/\S*\bborder\S*/g, '')
  return (
    <Themed
      of={of}
      data={{ label: t('loading'), look }}
      fallback={<TurningRing className={className} {...props} />}
      root={{
        render: (
          <span
            data-slot="spinner"
            role="status"
            aria-label={t('loading')}
            className={cn(
              'inline-block shrink-0 leading-none',
              look === 'work' ? 'size-3' : 'size-4',
              place,
            )}
            {...props}
          />
        ),
      }}
    />
  )
})

function TurningRing({ className, ...props }: React.ComponentProps<'span'>) {
  const { t } = useTranslation('common')
  return (
    <span
      data-slot="spinner"
      role="status"
      aria-label={t('loading')}
      className={cn(
        'inline-block size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-current/18 border-t-(--text-secondary)',
        className,
      )}
      {...props}
    />
  )
}

export { RingSpinner, Spinner }
