import { describe, expect, it } from 'vitest'
import { plainTail } from '@shared/terminal-text'
import {
  LINE_OMITTED,
  MAX_STAGED_CHARS,
  POST_TAKEOVER_GRACE_MS,
  SensitiveOutputGuard,
  stripPasswordPromptSuffix,
} from './sensitive-output'

describe('stripPasswordPromptSuffix', () => {
  it('strips echoed secrets trailing interactive password/passphrase prompts while ignoring JSON', () => {
    expect(stripPasswordPromptSuffix("root@prod.example.com's password: S3cr3t!Pass")).toEqual({
      text: "root@prod.example.com's password:",
      redacted: true,
    })
    expect(stripPasswordPromptSuffix('[sudo] password for alice: hunter2')).toEqual({
      text: '[sudo] password for alice:',
      redacted: true,
    })
    expect(
      stripPasswordPromptSuffix("Enter passphrase for key '/Users/me/.ssh/id_ed25519': my-phrase"),
    ).toEqual({
      text: "Enter passphrase for key '/Users/me/.ssh/id_ed25519':",
      redacted: true,
    })
    expect(stripPasswordPromptSuffix('请输入密码：top-secret')).toEqual({
      text: '请输入密码：',
      redacted: true,
    })
    expect(stripPasswordPromptSuffix("root@prod.example.com's password: ")).toEqual({
      text: "root@prod.example.com's password: ",
      redacted: false,
    })
    expect(stripPasswordPromptSuffix('{"password": "not-a-prompt"}')).toEqual({
      text: '{"password": "not-a-prompt"}',
      redacted: false,
    })
    expect(stripPasswordPromptSuffix('  "password": "not-a-prompt"')).toEqual({
      text: '  "password": "not-a-prompt"',
      redacted: false,
    })
    expect(stripPasswordPromptSuffix('Permission denied (publickey,password).')).toEqual({
      text: 'Permission denied (publickey,password).',
      redacted: false,
    })
  })
})

describe('SensitiveOutputGuard', () => {
  it('scrubs ANSI-split zsh-syntax-highlighting echoes, backspaced fragments, and regex metacharacters', () => {
    const guard = new SensitiveOutputGuard()
    const now = 1_000
    let buf = ''
    buf += guard.ingestOutput('% ssh user@host\r\n', now)
    guard.beginTakeover(now)

    // Focus report followed by bracketed paste with edits and regex metacharacters.
    guard.recordUserInput('\x1b[I', { inTakeover: true, isPasswordPrompt: false, now })
    guard.recordUserInput('\x1b[200~p@ss[1].*X\x7f!?\x1b[201~\r', {
      inTakeover: true,
      isPasswordPrompt: false,
      now,
    })

    // Simulate zsh-syntax-highlighting splitting ANSI color codes between echoed characters
    // plus a shell command-not-found error reflecting the edited password.
    buf += guard.ingestOutput(
      '\x1b[31mp@ss[1].*X\x1b[1D\x1b[K!?\x1b[0m\r\nzsh: command not found: p@ss[1].*!?\r\n% ',
      now + 10,
    )
    guard.endTakeover(now + 20)

    const { append, preview } = guard.drainOrPreviewStaged(now + 25)
    const final = guard.sanitizePlainOutput(plainTail(buf + append + preview, 50))
    expect(final).not.toContain('p@ss[1].*!?')
    expect(final).not.toContain('p@ss[1].*X')
    expect(final).toContain('zsh: command not found: [redacted]')
    expect(final).toContain('%')
  })

  it('coalesces split-packet echoes across handBack and preserves clean prompts starting with $', () => {
    const guard = new SensitiveOutputGuard()
    let now = 5_000
    let buf = ''
    buf += guard.ingestOutput("% ssh root@box\r\nroot@box's password: ", now)
    guard.beginTakeover(now)
    guard.recordUserInput('$ecretPass99\r', { inTakeover: true, isPasswordPrompt: true, now })

    // First half of echoed secret arrives right before handBack; second half arrives after handBack.
    buf += guard.ingestOutput('$ecret', now + 5)
    guard.endTakeover(now + 10)

    // Mid-grace read must not leak the partial `$ecret` prefix.
    const mid = guard.drainOrPreviewStaged(now + 15)
    const midOut = guard.sanitizePlainOutput(plainTail(buf + mid.append + mid.preview, 50))
    expect(midOut).not.toContain('$ecret')

    // Remaining half arrives along with post-auth banner and `$ ` prompt.
    buf += guard.ingestOutput('Pass99\r\nWelcome to box\r\n$ ', now + 20)
    const after = guard.drainOrPreviewStaged(now + 25)
    const afterOut = guard.sanitizePlainOutput(plainTail(buf + after.append + after.preview, 50))
    expect(afterOut).not.toContain('$ecret')
    expect(afterOut).not.toContain('Pass99')
    expect(afterOut).toContain("root@box's password:")
    expect(afterOut).toContain('Welcome to box')
    expect(afterOut).toContain('$')

    // After grace window expires, staged prompt drains cleanly into the buffer.
    now += POST_TAKEOVER_GRACE_MS + 100
    const drained = guard.drainOrPreviewStaged(now)
    expect(drained.append).toBe('$ ')
  })

  it('drops short 3-char takeover passwords without mangling unrelated numbers in later output', () => {
    const guard = new SensitiveOutputGuard()
    const now = 1_000
    let buf = ''
    buf += guard.ingestOutput('% ssh user@host\r\n', now)
    guard.beginTakeover(now)
    guard.recordUserInput('123\r', { inTakeover: true, isPasswordPrompt: false, now })
    buf += guard.ingestOutput('123\r\nWelcome to host 12345\r\nuser@host:~$ ', now + 10)
    guard.endTakeover(now + 20)

    const { append, preview } = guard.drainOrPreviewStaged(now + 25)
    const out = guard.sanitizePlainOutput(plainTail(buf + append + preview, 50))
    expect(out.split('\n')).not.toContain('123')
    expect(out).toContain('Welcome to host 12345')
    expect(out).toContain('user@host:~$')
  })

  it('scrubs secrets hidden before a carriage return overwrite so they never enter agentReplay', () => {
    const guard = new SensitiveOutputGuard()
    const now = 1_000
    guard.beginTakeover(now)
    guard.recordUserInput('HiddenSecret99\r', { inTakeover: true, isPasswordPrompt: false, now })
    const ingested = guard.ingestOutput('HiddenSecret99\r              \r\nReady\r\n', now + 10)
    expect(ingested).not.toContain('HiddenSecret99')
    expect(ingested).toContain('Ready')
  })
})

describe('a line over the staging limit', () => {
  const now = 1_000
  const secret = 'HiddenSecret99'

  /** What an agent reads after `chunks` arrive during a takeover in which `secret` was typed. */
  function read(chunks: string[], before = ''): string {
    const guard = new SensitiveOutputGuard()
    let given = before ? guard.ingestOutput(before, now) : ''
    guard.beginTakeover(now)
    guard.recordUserInput(`${secret}\r`, { inTakeover: true, isPasswordPrompt: false, now })
    for (const chunk of chunks) {
      given += guard.ingestOutput(chunk, now)
      const { append, preview } = guard.drainOrPreviewStaged(now)
      given += append
      expect(guard.sanitizePlainOutput(plainTail(given + preview, 50))).not.toContain(secret)
    }
    return guard.sanitizePlainOutput(plainTail(given + guard.drainOrPreviewStaged(now).preview, 50))
  }

  /** `text` in one piece, and cut in two at each place around the limit. */
  function cuts(text: string): string[][] {
    const places = [1, MAX_STAGED_CHARS / 2, text.indexOf('\n'), text.indexOf('\n') + 1]
    for (let at = -20; at <= 20; at++) places.push(MAX_STAGED_CHARS + at)
    return [[text], ...places.map((at) => [text.slice(0, at), text.slice(at)])]
  }

  it('keeps a line up to the limit and leaves out a longer one however it arrives', () => {
    const fits = 'x'.repeat(MAX_STAGED_CHARS)
    for (const chunks of cuts(`${fits}\r\nnext\r\n`)) expect(read(chunks)).toMatch(/x\nnext$/)
    for (const chunks of cuts(`${fits}x\r\nnext\r\n`)) {
      expect(read(chunks)).toBe(`${LINE_OMITTED}\nnext`)
    }
  })

  it('gives nothing of the line, before or after the limit', () => {
    const pad = (length: number): string => 'x'.repeat(length)
    const lines = [
      `${secret}${pad(MAX_STAGED_CHARS)}`,
      `${pad(MAX_STAGED_CHARS - 7)}${secret}${pad(20)}`,
      `${pad(MAX_STAGED_CHARS - 5)}password: ${secret}`,
      `${pad(MAX_STAGED_CHARS - 5)}\r${secret}`,
      `${pad(MAX_STAGED_CHARS - 7)}Hidden\x1b[31mSecret\x1b[0m99`,
      `${pad(MAX_STAGED_CHARS)}x\r% ${secret}`,
    ]
    for (const line of lines) {
      for (const chunks of cuts(`${line}\nnext\n`)) {
        expect(read(chunks)).toBe(`${LINE_OMITTED}\nnext`)
      }
    }
  })

  it('leaves out the rest of the line after the protection ends, and then recovers', () => {
    const guard = new SensitiveOutputGuard()
    guard.beginTakeover(now)
    const long = 'x'.repeat(MAX_STAGED_CHARS + 1)
    expect(plainTail(guard.ingestOutput(long, now), 1)).toBe(LINE_OMITTED)
    guard.endTakeover(now)
    const later = now + POST_TAKEOVER_GRACE_MS + 1
    expect(guard.drainOrPreviewStaged(later)).toEqual({ append: '', preview: '' })
    expect(guard.ingestOutput(secret, later)).toBe('')
    expect(guard.ingestOutput(`${secret}\nnext\n$ `, later)).toBe('\nnext\n$ ')
    expect(guard.ingestOutput(long, later)).toBe(long)
  })

  it('stands in for the start of the line and keeps an open control sequence hidden', () => {
    const long = 'x'.repeat(MAX_STAGED_CHARS + 1)
    expect(read([`${long}\nnext\n`], '\x1b]0;a title')).toBe(LINE_OMITTED)
    expect(read([`${long}\x07\nnext\n`], '\x1b]0;a title')).toBe(`${LINE_OMITTED}\nnext`)
    expect(read([`\x1b]52;c;${long}`, '\nmore\x07\nnext\n'])).toBe(`${LINE_OMITTED}\nnext`)
    expect(read([`${long}\nnext\n`], 'start of the line')).toBe(`${LINE_OMITTED}\nnext`)
  })
})
