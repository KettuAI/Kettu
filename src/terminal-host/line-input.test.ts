import { describe, expect, it } from 'vitest'
import { mayContinueAcrossLines, UnsubmittedInputTracker } from './line-input'

describe('UnsubmittedInputTracker', () => {
  it('starts clean and marks plain typing dirty until Enter on a complete line', () => {
    const tracker = new UnsubmittedInputTracker()
    expect(tracker.hasUnsubmitted).toBe(false)

    tracker.recordInput('rm -rf dist')
    expect(tracker.hasUnsubmitted).toBe(true)

    tracker.recordInput('\r')
    expect(tracker.hasUnsubmitted).toBe(false)
  })

  it('stays dirty when text follows Enter in the same chunk', () => {
    const tracker = new UnsubmittedInputTracker()
    tracker.recordInput('ls\rrm -rf ')
    expect(tracker.hasUnsubmitted).toBe(true)
  })

  it.each([
    'rm -rf \\',
    'echo "unclosed',
    "echo 'unclosed",
    'echo `date',
    'cat <<EOF',
    'echo hi |',
    'echo hi &&',
    'echo hi ||',
    'echo hi ^',
    'if true; then',
    'for x in a b',
    'while true',
    'echo $(pwd',
    'foo() {',
  ])('stays dirty after Enter when the line may open a continuation prompt (%s)', (line) => {
    expect(mayContinueAcrossLines(line)).toBe(true)
    const tracker = new UnsubmittedInputTracker()
    tracker.recordInput(`${line}\r`)
    expect(tracker.hasUnsubmitted).toBe(true)

    // A second Enter while uncertain still cannot prove the continuation closed.
    tracker.recordInput('still typing\r')
    expect(tracker.hasUnsubmitted).toBe(true)

    // Ctrl+C at a normal prompt aborts the continuation cleanly.
    tracker.recordInput('\x03')
    expect(tracker.hasUnsubmitted).toBe(false)
  })

  it('stays dirty on ambiguous editing, history, tab, escape, and Alt+Enter keys', () => {
    for (const seq of [
      'rm\x7f\x7f', // Backspace may not empty vi-mode / tab-expanded lines
      'rm\x15', // Ctrl+U does not clear in vi-mode / PowerShell / cmd
      'rm\x17', // Ctrl+W
      '\x1b[A', // Up arrow recalls history onto the prompt line
      '\x09', // Tab completion
      '\x12', // Ctrl+R reverse search
      '\x1b\r', // Alt+Enter inserts a newline without submitting
      'rm\x7f\r', // Backspace makes exact line content uncertain on Enter
    ]) {
      const tracker = new UnsubmittedInputTracker()
      tracker.recordInput(seq)
      expect(tracker.hasUnsubmitted, JSON.stringify(seq)).toBe(true)
    }
  })

  it('keeps bracketed paste dirty across Enter, Ctrl+C, and split chunks', () => {
    const tracker = new UnsubmittedInputTracker()
    tracker.recordInput('\x1b[200~rm -rf foo\recho bar\x03')
    expect(tracker.hasUnsubmitted).toBe(true)

    // Split closing marker across chunks (`\x1b[20` + `1~`) still ends paste mode while staying dirty.
    tracker.recordInput('tail\x1b[20')
    expect(tracker.hasUnsubmitted).toBe(true)
    tracker.recordInput('1~')
    expect(tracker.hasUnsubmitted).toBe(true)

    // Pressing Enter after an uncertain paste still stays conservative until Ctrl+C.
    tracker.recordInput('\r')
    expect(tracker.hasUnsubmitted).toBe(true)
    tracker.recordInput('\x03')
    expect(tracker.hasUnsubmitted).toBe(false)
  })

  it('ignores terminal protocol replies without dirtying or corrupting the line', () => {
    const tracker = new UnsubmittedInputTracker()
    const reports = [
      '\x1b[I',
      '\x1b[O',
      '\x1b[1;1R',
      '\x1b[?1;1R',
      '\x1b[0n',
      '\x1b[?1;2c',
      '\x1b[>0;276;0c',
      '\x1b[?2004;2$y',
      '\x1b[8;24;80t',
      '\x1b]11;rgb:0000/0000/0000\x1b\\',
      '\x1bP1$r0m\x1b\\',
    ]
    for (const report of reports) tracker.recordInput(report)
    expect(tracker.hasUnsubmitted).toBe(false)

    // Focus/report events interleaved with ordinary typing do not prevent clean Enter submission.
    tracker.recordInput('ls')
    tracker.recordInput('\x1b[O')
    tracker.recordInput('\x1b[I')
    tracker.recordInput(' -la\r')
    expect(tracker.hasUnsubmitted).toBe(false)
  })

  it('does not clear on Ctrl+C inside alternate screen, and clears password prompts on Enter', () => {
    const tracker = new UnsubmittedInputTracker()
    tracker.recordInput('q')
    tracker.recordInput('\x03', { alternateScreen: true })
    expect(tracker.hasUnsubmitted).toBe(true)

    // Password input with quotes/backspace still clears once submitted with Enter.
    tracker.recordInput('p"a\x7fss', { isPasswordPrompt: true })
    expect(tracker.hasUnsubmitted).toBe(true)
    tracker.recordInput('\r', { isPasswordPrompt: true })
    expect(tracker.hasUnsubmitted).toBe(false)

    // Extra text after Enter in the same chunk stays dirty.
    tracker.recordInput('secret\rrm -rf ', { isPasswordPrompt: true })
    expect(tracker.hasUnsubmitted).toBe(true)
  })
})
