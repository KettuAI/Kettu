import { describe, expect, it } from 'vitest'
import { createRedactor } from '@shared/log/redact'
import { commandLine } from './command-line'

const redact = createRedactor({
  home: '/Users/ada',
  platform: 'darwin',
  secrets: () => ['correct-horse-battery'],
})
const line = (command: string, ...args: string[]) => commandLine(command, args, false, redact)
const shell = (command: string) => commandLine(command, [], true, redact)

describe('the command line the user reads', () => {
  it('shows what ran', () => {
    expect(line('git', 'log', '-n', '5', 'a b')).toBe("git log -n 5 'a b'")
    expect(line('/Users/ada/bin/tool', '--path', '/Users/ada/x')).toBe('~/bin/tool --path ~/x')
    expect(shell('pnpm test | tail -5')).toBe('pnpm test | tail -5')
    expect(line('gh', 'pr', 'view', '--author', 'ada')).toBe('gh pr view --author ada')
  })

  it.each([
    ['--token', 'hunter2hunter2'],
    ['--password', 'hunter2 hunter2'],
    ['--api-key', "it's hunter2"],
    ['--auth-token=hunter2hunter2'],
    ['--client-secret=hunter2'],
    ['-u', 'ada:hunter2'],
    ['--user', 'ada:hunter2'],
    ['-H', 'Authorization: token hunter2hunter2'],
    ['-H', 'X-Api-Key: hunter2'],
    ['--header', 'Cookie: sid=hunter2; other=hunter2'],
    ['https://ada:hunter2@example.com/x.git'],
    ['--data', 'password=hunter2hunter2'],
    ['PASSWORD=hunter2'],
  ])('masks a secret in %s %s', (...args) => {
    const shown = line('curl', ...args, 'https://example.com')
    expect(shown).not.toMatch(/hunter2/)
    expect(shown).toMatch(/^curl .*redacted.*example\.com/)
    const quoted = args.map((arg) => (/[ ']/.test(arg) ? `"${arg}"` : arg)).join(' ')
    const inShell = shell(`curl ${quoted} https://example.com | jq .`)
    expect(inShell).not.toMatch(/hunter2/)
    expect(inShell).toMatch(/^curl /)
  })

  it('masks the secrets Kettu knows and the shapes of others, wherever they are', () => {
    for (const secret of [
      'correct-horse-battery',
      `sk-ant-api03-${'a1'.repeat(12)}`,
      `ghp_${'a1'.repeat(18)}`,
      `xoxb-${'1a'.repeat(12)}`,
      `glpat-${'a1'.repeat(12)}`,
      `AIza${'a1b2c'.repeat(7)}`,
    ]) {
      expect(line('echo', secret), secret).not.toContain(secret)
      expect(shell(`echo ${secret} > /tmp/x`), secret).not.toContain(secret)
    }
  })
})
