import { useTranslation } from 'react-i18next'
import { BlockCopy, BlockFrame, BlockSpacer } from '@renderer/features/session/markdown/block-frame'
import { snippetToPlainText, type SnippetLine } from './helpers'

const SYNTAX_CLASS = {
  comment: 'kp-syn-comment',
  type: 'kp-syn-type',
  string: 'kp-syn-string',
} as const

export function CodeSnippet({
  language = 'bash',
  lines,
}: {
  language?: string
  lines: readonly SnippetLine[]
}) {
  const { t } = useTranslation('common')
  const plain = snippetToPlainText(lines)
  return (
    <BlockFrame
      className="kp-snippet"
      header={
        <>
          <span className="block-frame-lang">{language}</span>
          <BlockSpacer />
          <div className="block-frame-tools">
            <BlockCopy text={plain} label={t('actions.copy')} />
          </div>
        </>
      }
    >
      <pre className="kp-snippet__pre" data-selectable="">
        <code>
          {lines.map((line, i) => (
            <span key={i} className="kp-snippet__line">
              <span className="kp-snippet__ln" aria-hidden>
                {i + 1}
              </span>
              <span className="kp-snippet__code">
                {line.map((tok, j) =>
                  tok.syntax ? (
                    <span key={j} className={SYNTAX_CLASS[tok.syntax]}>
                      {tok.text}
                    </span>
                  ) : (
                    <span key={j}>{tok.text}</span>
                  ),
                )}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </BlockFrame>
  )
}
