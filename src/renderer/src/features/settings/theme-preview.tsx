import { useMemo, type CSSProperties } from 'react'
import type { ThemeColors, ThemeMode } from '@shared/themes'
import { useDark } from '@renderer/hooks/use-dark'
import { cn } from '@renderer/lib/utils'
import { BUILTIN_COLORS, previewColors } from './theme-colors'

/**
 * A theme as a small window: the desk with the sidebar's rows, and a sheet with a title, two lines
 * of text and a button. It draws only the preview tokens a Marketplace listing carries, so a theme
 * looks the same in Discover as once installed. Falls back to the single variant for single-mode themes.
 */
export function ThemePreview({
  light,
  dark,
  mode: explicitMode,
  compact = false,
  className,
}: {
  light?: ThemeColors
  dark?: ThemeColors
  mode?: ThemeMode
  compact?: boolean
  className?: string
}) {
  const appDark = useDark()
  const wanted: ThemeMode = explicitMode ?? (appDark ? 'dark' : 'light')
  const hasLight = light !== undefined
  const hasDark = dark !== undefined
  const mode: ThemeMode =
    wanted === 'dark'
      ? hasDark || !hasLight
        ? 'dark'
        : 'light'
      : hasLight || !hasDark
        ? 'light'
        : 'dark'
  const colors = mode === 'dark' ? dark : light
  const style = useMemo(
    () =>
      Object.fromEntries(
        Object.entries({
          ...previewColors(colors, mode),
          // The button in its accent, which an installed theme has and a summary may omit.
          'control-on': colors?.['control-on'] ?? BUILTIN_COLORS[mode]['control-on'],
        }).map(([token, color]) => [`--${token}`, color]),
      ) as CSSProperties,
    [colors, mode],
  )
  return (
    <span aria-hidden className={cn('k-theme__swatch', className)}>
      <span
        data-theme={mode}
        style={style}
        className={cn(
          'flex size-full overflow-hidden rounded-[inherit] bg-(--bg-sidebar)',
          compact ? 'gap-0.75 p-1' : 'gap-1.5 p-1.5',
        )}
      >
        <span
          className={cn(
            'flex flex-col',
            compact ? 'w-[24%] gap-0.75 pt-0.75' : 'w-[26%] gap-1 pt-1.5',
          )}
        >
          <span
            className={cn('rounded-full bg-(--primary-to) opacity-50', compact ? 'h-0.5' : 'h-1')}
          />
          {!compact && <span className="h-1 rounded-full bg-(--primary-to) opacity-30" />}
          <span className={cn('rounded-sm bg-(--bg-app)', compact ? 'h-1' : 'h-2')} />
          <span
            className={cn('rounded-full bg-(--primary-to) opacity-30', compact ? 'h-0.5' : 'h-1')}
          />
        </span>
        <span
          className={cn(
            'flex flex-1 flex-col rounded-tile bg-(--bg-app)',
            compact ? 'gap-0.75 p-1' : 'gap-1.25 p-2',
          )}
        >
          <span
            className={cn(
              'rounded-sm bg-(--primary-to)',
              compact ? 'h-0.75 w-3/4' : 'h-1.25 w-1/2',
            )}
          />
          <span
            className={cn(
              'rounded-sm bg-(--primary-to) opacity-25',
              compact ? 'h-0.5 w-full' : 'h-1 w-4/5',
            )}
          />
          <span
            className={cn(
              'rounded-sm bg-(--primary-to) opacity-25',
              compact ? 'h-0.5 w-2/3' : 'h-1 w-[64%]',
            )}
          />
          <span
            className={cn(
              'mt-auto self-end rounded-full bg-(--control-on)',
              compact ? 'h-1 w-[42%]' : 'h-2 w-[26%]',
            )}
          />
        </span>
      </span>
    </span>
  )
}
