import { describe, expect, it } from 'vitest'
import { markdownFiles } from './viewer-items'

describe('markdownFiles', () => {
  it('collects spaced local images following leading multi-backtick inline code', () => {
    const text = ['```inline code```', '', '![Diagram](./my photo.png)'].join('\n')
    expect(markdownFiles(text)).toEqual([{ path: './my photo.png', alt: 'Diagram' }])
  })

  it('skips spaced local images inside backtick fences and tilde fences with backtick info strings', () => {
    const text = [
      '```md',
      '![in backtick](./skip a.png)',
      '```',
      '',
      '~~~ ```info```',
      '![in tilde](./skip b.png)',
      '~~~',
      '',
      '![visible](./my photo.png)',
    ].join('\n')

    expect(markdownFiles(text)).toEqual([{ path: './my photo.png', alt: 'visible' }])
  })
})
