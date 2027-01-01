import { describe, expect, it } from 'vitest'
import { hasUnsentDraft, isLabelLine, previewLine } from './discussion-preview'

const REVIEW_BOT_BODY = [
  '<!-- coderabbit-ai-generated:v1 -->',
  '**<picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/major-16.svg" width="16" height="16" align="absmiddle" alt=""></picture> Major** · **Functional Correctness** · **Quick win**',
  '',
  '**Preserve explicit success reports for Routine children.**',
  '',
  'The fallback overwrites a child that already reported success.',
  '',
  '<details>',
  '<summary>Prompt for AI agents</summary>',
  '',
  '```',
  'Fix the fallback.',
  '```',
  '</details>',
].join('\n')

describe('previewLine', () => {
  it('passes over a line of severity and category labels', () => {
    expect(previewLine(REVIEW_BOT_BODY)).toBe(
      'Preserve explicit success reports for Routine children.',
    )
  })

  it('passes over a badge line led by a symbol or set in emphasis', () => {
    expect(
      previewLine('_⚠️ Potential issue_\n\n**Guard against a null session.** It crashes.'),
    ).toBe('Guard against a null session.')
    expect(previewLine('🛠️ Refactor suggestion\n\nMove this into its own module.')).toBe(
      'Move this into its own module.',
    )
    expect(previewLine('_Nitpick_\nRename the variable to say what it holds.')).toBe(
      'Rename the variable to say what it holds.',
    )
  })

  it('drops a badge image but keeps the title on its line', () => {
    const body =
      '**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Keep the draft when the send fails**\n\nMore text.'
    expect(previewLine(body)).toBe('Keep the draft when the send fails')
  })

  it('keeps a short comment that is only a label', () => {
    expect(previewLine('👍 LGTM')).toBe('👍 LGTM')
    expect(previewLine('Major · Security')).toBe('Major · Security')
  })

  it('keeps an ordinary first sentence', () => {
    expect(previewLine('This breaks on Windows. Use path.join instead.')).toBe(
      'This breaks on Windows.',
    )
    expect(previewLine('Nice')).toBe('Nice')
    expect(previewLine('看这里。后面还有')).toBe('看这里。')
  })

  it('skips code, rules and comments', () => {
    expect(previewLine('<!-- hidden -->\n```ts\nconst a = 1\n```\n---\nReal text here.')).toBe(
      'Real text here.',
    )
    expect(previewLine('<!-- never closed\nHidden text.')).toBe('')
  })

  it('cuts a long sentence', () => {
    const line = previewLine('a'.repeat(300))
    expect(line).toHaveLength(200)
    expect(line.endsWith('…')).toBe(true)
  })
})

describe('isLabelLine', () => {
  it('tells labels from sentences', () => {
    expect(isLabelLine('Minor | Style', 'Minor | Style')).toBe(true)
    expect(isLabelLine('Critical / Security', 'Critical / Security')).toBe(true)
    expect(isLabelLine('Use a set here.', 'Use a set here.')).toBe(false)
    expect(isLabelLine('Rename it', 'Rename it')).toBe(false)
    expect(isLabelLine('Rename it', '**Rename it**')).toBe(true)
    expect(
      isLabelLine(
        'This is long · and this part has far too many words to be a label',
        'This is long · and this part has far too many words to be a label',
      ),
    ).toBe(false)
  })
})

describe('hasUnsentDraft', () => {
  it('counts only a draft with something to send', () => {
    expect(hasUnsentDraft(undefined)).toBe(false)
    expect(hasUnsentDraft(null)).toBe(false)
    expect(hasUnsentDraft('  \n\t')).toBe(false)
    expect(hasUnsentDraft(' ok ')).toBe(true)
  })
})
