import 'katex/dist/katex.min.css'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BlockCopy } from './block-frame'
import { copyFormulas } from './formula-copy'
import { LiveContext } from './live'
import { drawTex, formulaView, type FormulaView, type TexError } from './tex'

// Once for the page, with the first formula: `data-tex` marks each one with its source.
document.addEventListener('copy', copyFormulas)

/** The source of a formula KaTeX could not read, with the part it stopped at in red. */
function Fallback({ tex, error, copyTex }: { tex: string; error: TexError; copyTex?: string }) {
  return (
    <code data-math-error="" data-tex={copyTex} title={error.message}>
      {tex.slice(0, error.start)}
      <mark>{tex.slice(error.start, error.end)}</mark>
      {tex.slice(error.end)}
    </code>
  )
}

/** KaTeX's drawing of `tex` in an element React leaves to it, or its source (formulaView). */
function Formula({ tex, display, reveal }: { tex: string; display: boolean; reveal?: string }) {
  const live = useContext(LiveContext)
  const ref = useRef<HTMLSpanElement>(null)
  const drawn = useRef<{ tex: string; display: boolean } | null>(null)
  const [failed, setFailed] = useState<{ tex: string; error: TexError; view: FormulaView } | null>(
    null,
  )
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    if (drawn.current?.tex === tex && drawn.current.display === display) return
    const error = drawTex(tex, display, element, live)
    drawn.current = error ? null : { tex, display }
    if (display) {
      const katexHtml = element.querySelector('.katex-display > .katex > .katex-html')
      const hasTag = Boolean(katexHtml?.querySelector(':scope > .tag'))
      const mathBlock = element.closest('[data-math-block]')
      if (mathBlock) {
        if (hasTag) mathBlock.setAttribute('data-math-tagged', '')
        else mathBlock.removeAttribute('data-math-tagged')
      }
      if (katexHtml) {
        if (hasTag) katexHtml.setAttribute('data-has-tag', '')
        else katexHtml.removeAttribute('data-has-tag')
      }
    }
    const view = formulaView(!!error, live, element.childNodes.length > 0)
    setFailed((current) => {
      if (!error) return current === null ? current : null
      if (
        current &&
        current.tex === tex &&
        current.view === view &&
        current.error.message === error.message &&
        current.error.start === error.start &&
        current.error.end === error.end
      ) {
        return current
      }
      return { tex, error, view }
    })
  }, [tex, display, live])
  const view = failed?.view ?? 'drawing'
  // On whichever element shows; a block's own element carries its source.
  const copyTex = display ? undefined : tex
  return (
    <>
      <span
        ref={ref}
        hidden={view !== 'drawing'}
        data-math-inline={display ? undefined : ''}
        data-tex={view === 'drawing' ? copyTex : undefined}
        data-reveal={reveal}
      />
      {failed && view === 'marked' && (
        <Fallback tex={failed.tex} error={failed.error} copyTex={copyTex} />
      )}
      {failed && view === 'source' && <code data-tex={copyTex}>{failed.tex}</code>}
    </>
  )
}

/** A formula in a line of text, at the text's own line height. `reveal`: see `reveal-marks.ts`. */
export function InlineMath({ tex, reveal }: { tex: string; reveal?: string }) {
  return <Formula tex={tex} display={false} reveal={reveal} />
}

/**
 * A formula on a line of its own: centered on a subtle ground, numbered on the right in the
 * message's order (globals.css counts them), with Copy LaTeX on hover.
 */
export function MathBlock({ tex, isIncomplete }: { tex: string; isIncomplete: boolean }) {
  const { t } = useTranslation('session')
  const source = tex.replace(/\n$/, '')
  return (
    <div data-math-block="" data-tex={source} className="group/math">
      {isIncomplete ? <code>{source}</code> : <Formula tex={source} display />}
      <span className="math-copy">
        <BlockCopy text={source} label={t('block.copyLatex')} />
      </span>
    </div>
  )
}
