import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { useCopied } from '../entries/use-copied'

/** The row over a block of code as the theme draws it. */
export function ThemedCodeHeader({
  of,
  code,
  language,
  file,
  title,
  lines,
  wrap,
  onWrap,
  fallback,
}: {
  of: ActiveComponent<'thread.code'>
  code: string
  language: string
  file: string | null | undefined
  title: ReactNode
  lines: number
  wrap: boolean
  onWrap: () => void
  fallback: ReactNode
}) {
  const { t } = useTranslation('session')
  const [copied, copy] = useCopied()
  const cut = file ? Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1 : 0
  return (
    <Themed
      of={of}
      data={{
        ...(language ? { language } : {}),
        ...(file ? { file: { folder: file.slice(0, cut), name: file.slice(cut) } } : {}),
        lines,
        wrap,
        copied,
      }}
      actions={{
        wrap: press({
          label: t('block.wrap'),
          tip: t('block.wrap'),
          onPress: onWrap,
          more: { 'aria-pressed': wrap },
        }),
        copy: press({ label: t('block.copy'), tip: t('block.copy'), onPress: () => copy(code) }),
      }}
      parts={{
        icon: file && <FileTypeIcon path={file} className="block-frame-icon" />,
        title,
      }}
      root={{ 'data-kettu-slot': 'code-block-header' }}
      fallback={fallback}
    />
  )
}
