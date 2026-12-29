import { describe, expect, it } from 'vitest'
import {
  joinCodeNotes,
  mayHoldReplyCards,
  parseReplyCard,
  replyCardFences,
  replyCardMarkdown,
  withoutReplyCards,
} from '.'

describe('#12372 CRLF reply card fence detection', () => {
  const LF_STATS = [
    '```ui stats',
    'title: T',
    '| Name | Value | Change |',
    '|---|---|---|',
    '| A | 1 | 0 |',
    '```',
    '',
    'After the card.',
  ].join('\n')

  it('detects cards and converts them with CRLF and CR-only line endings', () => {
    const crlf = LF_STATS.replaceAll('\n', '\r\n')
    const cr = LF_STATS.replaceAll('\n', '\r')
    const expected = withoutReplyCards(LF_STATS)

    expect(expected).toBe(
      '**T**\n\n| Name | Value | Change |\n|---|---|---|\n| A | 1 | 0 |\n\nAfter the card.',
    )
    expect(replyCardFences(crlf.split('\n'))).toHaveLength(1)
    expect(replyCardFences(crlf.split('\n'))[0]).toMatchObject({
      meta: 'stats',
      closed: true,
      start: 0,
      end: 6,
    })
    expect(replyCardFences(crlf.split('\n'))[0]!.source).not.toContain('\r')
    expect(withoutReplyCards(crlf)).toBe(expected)
    expect(withoutReplyCards(cr)).toBe(expected)
  })

  it('recognizes bare ui fences and tilde fences with CRLF line endings', () => {
    const bare = '```ui\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n```'
    expect(mayHoldReplyCards(bare)).toBe(true)
    expect(withoutReplyCards(bare)).toBe('| A | B |\n|---|---|\n| 1 | 2 |')

    const tilde = '~~~ui stats\r\ntitle: T\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n~~~'
    expect(mayHoldReplyCards(tilde)).toBe(true)
    expect(withoutReplyCards(tilde)).toBe('**T**\n\n| A | B |\n|---|---|\n| 1 | 2 |')
  })

  it('keeps CRLF text untouched when no actual ui card fence exists', () => {
    const wrapped =
      '````markdown\r\n```ui stats\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n```\r\n````'
    expect(replyCardFences(wrapped.split('\n'))).toEqual([])
    expect(withoutReplyCards(wrapped)).toBe(wrapped)
  })

  it('joins trailing code notes under CRLF and preserves input when nothing moves', () => {
    const crlfWithNotes = [
      '```ui code',
      'echo hello // (1)',
      '| grep h   // (2)',
      '```',
      '',
      '| Mark | Note |',
      '|---|---|',
      '| 1 | prints hello |',
      '| 2 | filters for h |',
    ].join('\r\n')
    const joined = joinCodeNotes(crlfWithNotes)
    expect(joined).toBe(
      [
        '```ui code',
        'echo hello // (1)',
        '| grep h   // (2)',
        '| Mark | Note |',
        '|---|---|',
        '| 1 | prints hello |',
        '| 2 | filters for h |',
        '```',
        '',
      ].join('\n'),
    )

    const noTrailingNotes = '```ui code\r\nconst x = 1\r\n```\r\n\r\nDone.'
    expect(joinCodeNotes(noTrailingNotes)).toBe(noTrailingNotes)
  })
})

describe('#12328 ui code lines starting with pipe are not truncated', () => {
  it('keeps shell pipes, pipeline operators, union types, and bitwise OR lines in raw code', () => {
    const shell = parseReplyCard('code', 'echo hello\n| grep h', true)
    expect(shell.raw).toBe('echo hello\n| grep h')
    expect(shell.head).toBeNull()
    expect(shell.rows).toEqual([])

    const pipe = parseReplyCard(
      'code',
      'const rows = db.query(sql)\n|> filter(Boolean)\nconsole.log(rows)',
      true,
    )
    expect(pipe.raw).toBe('const rows = db.query(sql)\n|> filter(Boolean)\nconsole.log(rows)')
    expect(pipe.head).toBeNull()
    expect(pipe.rows).toEqual([])

    const union = parseReplyCard('code', "type Status =\n| 'open'\n| 'closed'", true)
    expect(union.raw).toBe("type Status =\n| 'open'\n| 'closed'")
    expect(union.head).toBeNull()

    const bitwise = parseReplyCard('code', 'const mask = A\n| B | C\n| D | E', true)
    expect(bitwise.raw).toBe('const mask = A\n| B | C\n| D | E')
    expect(bitwise.head).toBeNull()
  })

  it('keeps Markdown tables embedded as code when they are not trailing notes tables', () => {
    const mdSample = parseReplyCard(
      'code',
      '# Report\n| Name | Value |\n|---|---|\n| Alice | 10 |\n| Bob | 20 |',
      true,
    )
    expect(mdSample.raw).toBe('# Report\n| Name | Value |\n|---|---|\n| Alice | 10 |\n| Bob | 20 |')
    expect(mdSample.head).toBeNull()
    expect(mdSample.rows).toEqual([])

    const markdownWordHead = parseReplyCard(
      'code',
      '# Formats\n| Markdown | HTML |\n|---|---|\n| *a* | <em>a</em> |',
      true,
    )
    expect(markdownWordHead.raw).toBe(
      '# Formats\n| Markdown | HTML |\n|---|---|\n| *a* | <em>a</em> |',
    )
    expect(markdownWordHead.head).toBeNull()

    const middleTable = parseReplyCard(
      'code',
      'const a = 1\n| Mark | Note |\n|---|---|\n| 1 | mid |\nconst b = 2',
      true,
    )
    expect(middleTable.raw).toBe(
      'const a = 1\n| Mark | Note |\n|---|---|\n| 1 | mid |\nconst b = 2',
    )
    expect(middleTable.head).toBeNull()
  })

  it('still extracts real trailing notes tables even after leading-pipe code lines', () => {
    const withPipeAndNotes = parseReplyCard(
      'code',
      [
        'echo hello // (1)',
        '| grep h   // (2)',
        '| Mark | Note |',
        '|---|---|',
        '| 1 | prints hello |',
        '| 2 | filters for h |',
      ].join('\n'),
      true,
    )
    expect(withPipeAndNotes.raw).toBe('echo hello // (1)\n| grep h   // (2)')
    expect(withPipeAndNotes.head).toEqual(['Mark', 'Note'])
    expect(withPipeAndNotes.rows).toEqual([
      ['1', 'prints hello'],
      ['2', 'filters for h'],
    ])

    const localized = parseReplyCard(
      'code',
      ['const a = 1', 'const b = 2', '| 行号 | 说明 |', '|---|---|', '| 1 | 初始化 a |'].join('\n'),
      true,
    )
    expect(localized.raw).toBe('const a = 1\nconst b = 2')
    expect(localized.head).toEqual(['行号', '说明'])
    expect(localized.rows).toEqual([['1', '初始化 a']])

    const noRule = parseReplyCard(
      'code',
      ['foo() // (1)', '| Mark | Note |', '| 1 | calls foo |'].join('\n'),
      true,
    )
    expect(noRule.raw).toBe('foo() // (1)')
    expect(noRule.head).toEqual(['Mark', 'Note'])
    expect(noRule.rows).toEqual([['1', 'calls foo']])

    const customHead = parseReplyCard(
      'code',
      ['foo() // (1)', '| Ref | Explanation |', '|---|---|', '| 1 | calls foo |'].join('\n'),
      true,
    )
    expect(customHead.raw).toBe('foo() // (1)')
    expect(customHead.head).toEqual(['Ref', 'Explanation'])
    expect(customHead.rows).toEqual([['1', 'calls foo']])

    const streamingHead = parseReplyCard('code', 'foo() // (1)\n| Mark | Note |', false)
    expect(streamingHead.raw).toBe('foo() // (1)')
  })
})

describe('#12329 ui code preserves leading --- and nested fences', () => {
  it('keeps leading --- in YAML frontmatter with or without a blank line or settings', () => {
    const plain = parseReplyCard('code', '---\ntitle: hello\n---\nbody', true)
    expect(plain.raw).toBe('---\ntitle: hello\n---\nbody')
    expect(plain.set).toEqual({})

    const blankFirst = parseReplyCard('code', '\n---\ntitle: hello\n---', true)
    expect(blankFirst.raw).toBe('\n---\ntitle: hello\n---')

    const withSettings = parseReplyCard(
      'code',
      'title: Frontmatter\nlang: yaml\n\n---\ntitle: hello\n---\nbody',
      true,
    )
    expect(withSettings.set).toEqual({ title: 'Frontmatter', lang: 'yaml' })
    expect(withSettings.raw).toBe('---\ntitle: hello\n---\nbody')
  })

  it('keeps nested fenced blocks verbatim in code cards while drafts still strip ---', () => {
    const nested = parseReplyCard('code', '```bash\nnpm i\n```', true)
    expect(nested.raw).toBe('```bash\nnpm i\n```')

    const nestedWithSettings = parseReplyCard('code', 'lang: markdown\n\n```bash\nnpm i\n```', true)
    expect(nestedWithSettings.set).toEqual({ lang: 'markdown' })
    expect(nestedWithSettings.raw).toBe('```bash\nnpm i\n```')

    const draft = parseReplyCard('draft', 'subject: Update\n---\nShip on Friday.', true)
    expect(draft.set).toEqual({ subject: 'Update' })
    expect(draft.raw).toBe('Ship on Friday.')
  })
})

describe('#12982 unchecked checkboxes stay waiting before progressive heuristics', () => {
  it('keeps [ ] steps waiting and retains [ ] in Markdown copy even with ing/正在/中 words', () => {
    const source = [
      '- [ ] Review pricing',
      '- [ ] Check formatting tomorrow',
      '- [ ] Pending review',
      '- [ ] 正在检查定价',
      '- [ ] 备份中',
      '1. [ ] Update billing',
      '- [x] Verify',
    ].join('\n')
    const card = parseReplyCard('steps', source, true)
    expect(card.rows).toEqual([
      ['Review pricing', 'waiting'],
      ['Check formatting tomorrow', 'waiting'],
      ['Pending review', 'waiting'],
      ['正在检查定价', 'waiting'],
      ['备份中', 'waiting'],
      ['Update billing', 'waiting'],
      ['Verify', 'done'],
    ])
    const expectedMarkdown = [
      '- [ ] Review pricing',
      '- [ ] Check formatting tomorrow',
      '- [ ] Pending review',
      '- [ ] 正在检查定价',
      '- [ ] 备份中',
      '- [ ] Update billing',
      '- [x] Verify',
    ].join('\n')
    expect(replyCardMarkdown(card)).toBe(expectedMarkdown)
    expect(withoutReplyCards(`\`\`\`ui steps\n${source}\n\`\`\``)).toBe(expectedMarkdown)
  })

  it('still infers running for unboxed and in-progress-marked progressive items', () => {
    const source = [
      '- Deploying release',
      '- 正在同步',
      '- 构建中',
      '- [~] Running checks',
      '- [~] Review price',
      '- [X] Complete',
    ].join('\n')
    const card = parseReplyCard('steps', source, true)
    expect(card.rows).toEqual([
      ['Deploying release', 'running'],
      ['正在同步', 'running'],
      ['构建中', 'running'],
      ['Running checks', 'running'],
      ['Review price', 'waiting'],
      ['Complete', 'done'],
    ])
  })
})

describe('moved cards: Marketplace resolution and legacy fallback', () => {
  const installed = (name: string) =>
    ['timeline', 'checks', 'draft', 'code'].includes(name) ? `kettu-labs/${name}` : null

  it('resolves bare moved card names and aliases to installed Marketplace cards', () => {
    const timeline = parseReplyCard(
      'timeline',
      '| Time | What |\n|---|---|\n| 09:00 | Standup |',
      true,
      installed,
    )
    expect(timeline.type).toBe('kettu-labs/timeline')
    expect(timeline.rows).toEqual([['09:00', 'Standup']])

    const alias = parseReplyCard(
      'schedule',
      '| Time | What |\n|---|---|\n| 09:00-10:00 | Focus |',
      true,
      installed,
    )
    expect(alias.type).toBe('kettu-labs/timeline')
  })

  it('falls back to legacy native card types when no Marketplace card is installed', () => {
    const card = parseReplyCard('checks', '| Name | State |\n|---|---|\n| Lint | pass |', true)
    expect(card.type).toBe('checks')
    expect(card.rows).toEqual([['Lint', 'pass']])
  })

  it('keeps legacy raw draft and code blocks native even when a Marketplace card of the same id is installed', () => {
    const legacyDraft = parseReplyCard(
      'draft',
      'to: team@example.com\nsubject: Ship\n---\nShipping today.',
      true,
      installed,
    )
    expect(legacyDraft.type).toBe('draft')
    expect(legacyDraft.raw).toBe('Shipping today.')

    const legacyCode = parseReplyCard(
      'code',
      'lang: ts\n\nconst ok = true // (1)\n| Mark | Note |\n|---|---|\n| 1 | Flag |',
      true,
      installed,
    )
    expect(legacyCode.type).toBe('code')
    expect(legacyCode.raw).toBe('const ok = true // (1)')
    expect(legacyCode.rows).toEqual([['1', 'Flag']])

    const marketDraft = parseReplyCard(
      'draft',
      'to: team@example.com\n| Paragraph |\n|---|\n| Shipping today. |',
      true,
      installed,
    )
    expect(marketDraft.type).toBe('kettu-labs/draft')
    expect(marketDraft.rows).toEqual([['Shipping today.']])
  })
})

describe('#12177 trailing table after settings-only card block', () => {
  it('joins a table written right after a finished settings-only card block and reads it in plain output', () => {
    const markdown = [
      '```ui kettu-labs/waterfall',
      'title: Splitting the editor cut 420 KB',
      'unit: KB',
      '```',
      '',
      '| Step | Change |',
      '|---|---|',
      '| Before | 1800 |',
      '| Split the editor | -420 |',
      '',
      'After the card.',
    ].join('\n')

    const joined = joinCodeNotes(markdown)
    const [fence] = replyCardFences(joined.split('\n'))
    expect(fence).toBeDefined()
    const card = parseReplyCard('kettu-labs/waterfall', fence!.source, true)
    expect(card.set).toEqual({
      title: 'Splitting the editor cut 420 KB',
      unit: 'KB',
    })
    expect(card.head).toEqual(['Step', 'Change'])
    expect(card.rows).toEqual([
      ['Before', '1800'],
      ['Split the editor', '-420'],
    ])
    expect(joined).toContain('```\n\nAfter the card.')
    expect(withoutReplyCards(markdown)).toBe(
      [
        '**Splitting the editor cut 420 KB**',
        '',
        '| Step | Change |',
        '|---|---|',
        '| Before | 1800 |',
        '| Split the editor | -420 |',
        '',
        'After the card.',
      ].join('\n'),
    )
  })

  it('works for built-in table cards and CRLF line endings', () => {
    const crlf = [
      '```ui stats',
      'title: Build',
      '```',
      '',
      '| Metric | Value |',
      '|---|---|',
      '| Size | 420 KB |',
    ].join('\r\n')
    const joined = joinCodeNotes(crlf)
    const [fence] = replyCardFences(joined.split('\n'))
    const card = parseReplyCard('stats', fence!.source, true)
    expect(card.rows).toEqual([['Size', '420 KB']])
    expect(withoutReplyCards(crlf)).toBe(
      '**Build**\n\n| Metric | Value |\n|---|---|\n| Size | 420 KB |',
    )

    const singleCol = [
      '```ui todo',
      'title: Next',
      '```',
      '',
      '| Task |',
      '|---|',
      '| Ship fix |',
    ].join('\n')
    expect(withoutReplyCards(singleCol)).toBe('**Next**\n\n| Task |\n|---|\n| Ship fix |')
  })

  it('keeps a table as plain Markdown when other text lies between the block and the table', () => {
    const markdown = [
      '```ui kettu-labs/waterfall',
      'title: Splitting the editor cut 420 KB',
      'unit: KB',
      '```',
      '',
      'Here is a separate breakdown:',
      '',
      '| Step | Change |',
      '|---|---|',
      '| Before | 1800 |',
    ].join('\n')

    expect(joinCodeNotes(markdown)).toBe(markdown)
  })

  it('does not attach trailing tables to blocks that already have rows, lack settings, stay open, or are raw cards', () => {
    const withRows = [
      '```ui stats',
      'title: Build',
      '| Metric | Value |',
      '|---|---|',
      '| Time | 4s |',
      '```',
      '',
      '| Other | Value |',
      '|---|---|',
      '| Extra | 1 |',
    ].join('\n')
    expect(joinCodeNotes(withRows)).toBe(withRows)

    const noSettings = ['```ui table', '```', '', '| A | B |', '|---|---|', '| 1 | 2 |'].join('\n')
    expect(joinCodeNotes(noSettings)).toBe(noSettings)

    const unclosed = [
      '```ui stats',
      'title: Build',
      '',
      '| A | B |',
      '|---|---|',
      '| 1 | 2 |',
    ].join('\n')
    expect(joinCodeNotes(unclosed)).toBe(unclosed)

    for (const rawKind of ['code', 'draft', 'app']) {
      const rawCard = [
        `\`\`\`ui ${rawKind}`,
        'title: Sample',
        '```',
        '',
        '| Step | Change |',
        '|---|---|',
        '| Before | 1800 |',
      ].join('\n')
      expect(joinCodeNotes(rawCard)).toBe(rawCard)
    }
  })
})
