import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { CodeBlock } from 'streamdown'
import { tooLargeForHighlight } from '@shared/code-highlight-limit'
import { LongCode } from './long-code'

/**
 * The code of a block, highlighted; past the size that is highlighted, as a long text that draws
 * only the rows in view.
 */
export function CodeBody({
  code,
  language,
  wrap = false,
  isIncomplete = false,
  lineNumbers = true,
  startLine,
}: {
  code: string
  language: string
  wrap?: boolean
  isIncomplete?: boolean
  lineNumbers?: boolean
  startLine?: number
}) {
  const { t } = useTranslation('session')
  const id = useId()
  if (tooLargeForHighlight(code)) {
    return (
      <LongCode
        id={id}
        code={code}
        label={language || t('block.source')}
        wrap={wrap}
        startLine={startLine}
      />
    )
  }
  return (
    <CodeBlock
      code={code}
      language={language}
      isIncomplete={isIncomplete}
      lineNumbers={lineNumbers}
      startLine={startLine}
    />
  )
}
