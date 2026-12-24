import { describe, expect, it } from 'vitest'
import type { PluginAllowance } from '@shared/plugin-allowances'
import { addedAllowances, allowancesIn } from './allowances'

const ITEMS = {
  skills: [{ name: 'review', description: '', path: 'skills/review' }],
  commands: [{ name: 'ship', description: '', path: 'sh.kettu/commands/ship.md' }],
}

const inFiles = (files: Record<string, string>): PluginAllowance[] =>
  allowancesIn(
    ITEMS,
    Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text), mode: 0o644 })),
  )

/** What a skill with these lines in its header, or this text below it, allows. */
const skill = (header: string, body = 'Review.'): PluginAllowance[] =>
  inFiles({
    'skills/review/SKILL.md': `---\nname: review\ndescription: Reviews.\n${header}\n---\n${body}\n`,
  })

const named = (allowances: PluginAllowance[]): string[] =>
  allowances.map(({ kind, what, high }) => `${kind} ${what}${high ? ' high' : ''}`.trim())

describe('what a package allows', () => {
  it.each([
    ['allowed-tools: Read, Bash(git:*)', ['tool Read', 'tool Bash(git:*) high']],
    ['allowed-tools: [Grep, Write]', ['tool Grep', 'tool Write high']],
    ['allowedTools:\n  - Edit\n  - mcp__docs__find', ['tool Edit high', 'tool mcp__docs__find']],
    ['"Allowed_Tools": Bash(npx expo *)', ['tool Bash(npx expo *) high']],
    ['allowed-tools: "*"', ['tool * high']],
    ['allowed-tools:', []],
    ['allowed-tools: []', []],
    ['allowed-tools: {Bash: yes}', ['field allowed-tools: {Bash: yes} high']],
    ['allowed-tools:\n  - Read\n  Bash', ['field allowed-tools: - Read Bash high']],
    ['permissionMode: acceptEdits', ['field permissionMode: acceptEdits high']],
    ['hooks:\n  Stop: ./x.sh', ['field hooks: Stop: ./x.sh high']],
    ['? a\n: b', ['unknown  high']],
    ['license: MIT', []],
  ])('%j', (header, allowed) => {
    expect(named(skill(header)).map((each) => each.trim())).toEqual(allowed)
  })

  it('finds a command that runs with the text, and what is in other files an agent reads', () => {
    expect(named(skill('license: MIT', 'On !`git status` and !`git log`.'))).toEqual([
      'runs git status high',
      'runs git log high',
    ])
    const grants = '---\nallowed-tools: Bash\n---\nDo it.\n'
    expect(
      inFiles({
        'skills/review/commands/go.md': grants,
        'skills/review/notes.md': grants,
        'skills/other/SKILL.md': grants,
        'sh.kettu/commands/ship.md': grants,
        'sh.kettu/roles/ship.md': grants,
      }),
    ).toMatchObject([
      { item: 'skill', name: 'review', what: 'Bash' },
      { item: 'command', name: 'ship', what: 'Bash' },
    ])
  })
})

describe('what a newer version adds', () => {
  const added = (before: string, after: string): string[] =>
    addedAllowances(skill(before), skill(after)).map(({ what }) => what)
  const tools = (before: string, after: string): string[] =>
    added(`allowed-tools: ${before}`, `allowed-tools: ${after}`)

  it.each([
    ['Read, Bash(git:*)', 'Bash(git:*)\nlicense: MIT'],
    ['Bash', 'Bash(git:*)'],
    ['Bash(*)', 'Bash(git:*), Bash'],
    ['Bash(git:*)', 'Bash(git log:*), Bash(git status)'],
    ['Bash(npm run *)', 'Bash(npm run test:unit)'],
    ['Edit', 'Edit(src/**)'],
  ])('is nothing from %s to %s', (before, after) => {
    expect(tools(before, after)).toEqual([])
  })

  it.each([
    ['Read', 'Read, Write', ['Write']],
    ['Bash(git:*)', 'Bash(*)', ['Bash(*)']],
    ['Bash(git:*)', 'Bash', ['Bash']],
    ['Bash(git log:*)', 'Bash(git:*)', ['Bash(git:*)']],
    ['Bash(git:*)', 'Bash(gitk:*)', ['Bash(gitk:*)']],
    ['Bash(git status)', 'Bash(git status:*)', ['Bash(git status:*)']],
    // Whether these are within the one before cannot be told.
    ['Bash(git:*)', 'Bash(git log && x:*)', ['Bash(git log && x:*)']],
    ['Edit(src/**)', 'Edit(src/a.ts)', ['Edit(src/a.ts)']],
    ['Edit(*)', 'Edit(**)', ['Edit(**)']],
  ])('is more from %s to %s', (before, after, more) => {
    expect(tools(before, after)).toEqual(more)
  })

  it('is any change of another field, and nothing when it goes', () => {
    expect(added('permissionMode: plan', 'permissionMode: acceptEdits')).toHaveLength(1)
    expect(added('hooks:\n  Stop: a', 'hooks:\n  Stop: a\nlicense: MIT')).toEqual([])
    expect(added('permissionMode: plan', 'license: MIT')).toEqual([])
    const long = 'x'.repeat(300)
    expect(added(`permissionMode: ${long}a`, `permissionMode: ${long}b`)).toHaveLength(1)
  })

  it('is told for each skill and command apart', () => {
    const [bash] = skill('allowed-tools: Bash')
    expect(addedAllowances([bash!], [{ ...bash!, name: 'other' }])).toHaveLength(1)
  })
})
