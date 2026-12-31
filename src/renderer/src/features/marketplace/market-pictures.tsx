// What a card shows of something known by its looks: a workflow's steps, a theme as a small window,
// and the characters of a pack of Bot avatars.

import type { CSSProperties, ReactNode } from 'react'
import { UserIcon, UserMultipleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ThemeColors, ThemeMode } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { BUILTIN_COLORS, previewColors } from '@renderer/features/settings/theme-colors'
import { cn } from '@renderer/lib/utils'
import type { FlowStep } from './flow-steps'
import { themeAccent, packStage } from './look-colors'

/** The most steps a picture draws; a longer workflow ends in how many more there are. */
const DRAWN = 6

export function StepsPicture({
  steps,
  className,
  all = false,
}: {
  steps: readonly FlowStep[]
  className?: string
  all?: boolean
}) {
  const shown = all || steps.length <= DRAWN ? steps : steps.slice(0, DRAWN - 1)
  const more = steps.length - shown.length
  return (
    <div className={cn('mkt-pic__v mkt-steps', className)}>
      <StepsRow steps={shown} more={more} />
    </div>
  )
}

/** The steps alone, for a place that has a ground of its own. */
export function StepsRow({ steps, more = 0 }: { steps: readonly FlowStep[]; more?: number }) {
  return (
    <>
      {steps.map((step, index) => (
        <div
          key={`${index}:${step.name}`}
          className="mkt-step"
          data-you={step.by === 'you' ? '' : undefined}
        >
          <i>
            {step.by === 'you' ? (
              <Icon icon={UserIcon} size={12} />
            ) : step.by === 'both' ? (
              <Icon icon={UserMultipleIcon} size={12} />
            ) : (
              index + 1
            )}
          </i>
          <span>{step.name}</span>
        </div>
      ))}
      {more > 0 && (
        <div className="mkt-step">
          <i>+{more}</i>
        </div>
      )}
    </>
  )
}

/** A window of Kettu wearing a theme, drawn to scale in whatever space it is given. */
export function ThemeWindow({
  colors,
  mode,
}: {
  colors: ThemeColors | undefined
  mode: ThemeMode
}) {
  const { t } = useTranslation('marketplace')
  const c = previewColors(colors, mode)
  const style = {
    '--win-app': c['bg-app'],
    '--win-side': c['bg-sidebar'],
    '--win-soft': c['bg-subtle'],
    // A listing gives the colors of its surfaces alone; its text is then Kettu's own in that mode.
    '--win-ink': colors?.['text-primary'] ?? BUILTIN_COLORS[mode]['text-primary'],
    '--win-code': colors?.['bg-code-block'] ?? c['bg-subtle'],
    '--win-send': themeAccent(colors, mode),
  } as CSSProperties
  return (
    <div className="mkt-win" style={style} aria-hidden>
      <aside>
        <em />
        {(['new', 'here', 'speed', 'notes', 'test'] as const).map((row) => (
          <span key={row} data-on={row === 'here' ? '' : undefined}>
            {t(`market.sample.${row}`)}
          </span>
        ))}
      </aside>
      <div>
        <span className="mkt-win__title">{t('market.sample.here')}</span>
        <p data-me="">{t('market.sample.ask')}</p>
        <p>{t('market.sample.answer')}</p>
        <pre>{'pnpm test pricing\n12 passed in 1.4s'}</pre>
        <span className="mkt-win__field">
          {t('market.sample.field')}
          <i />
        </span>
      </div>
    </div>
  )
}

/** A theme's card: its light window with the dark one over the right part, or the one it has. */
export function ThemePicture({
  light,
  dark,
  image,
  frame,
}: {
  light?: ThemeColors
  dark?: ThemeColors
  /** The theme's own preview picture, when it brings one. */
  image?: string | null
  /** Told the element, to read the picture once it is in view. */
  frame?: (element: Element | null) => void
}) {
  return (
    <div ref={frame} className="mkt-pic__v">
      {image ? (
        <img className="mkt-pic__img" src={image} alt="" loading="lazy" decoding="async" />
      ) : (
        <div className="mkt-two">
          {(light || !dark) && <ThemeWindow colors={light} mode="light" />}
          {dark && <ThemeWindow colors={dark} mode="dark" />}
        </div>
      )}
    </div>
  )
}

export function FacesPicture({ packKey, children }: { packKey: string; children: ReactNode }) {
  return (
    <div className="mkt-pic__v mkt-faces" style={packStage(packKey)}>
      {children}
    </div>
  )
}
