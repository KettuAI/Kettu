import { describe, expect, it, vi } from 'vitest'
import { ControlWait } from '@shared/control'
import {
  mayContinueAcrossLines,
  runAgentInExisting,
  UnsubmittedInputTracker,
  verifyAndRunExisting,
  type ExistingRunTarget,
} from './line-input'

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

  it('recovers after Enter once OSC 133 prompt or busy -> idle confirms an empty prompt', () => {
    for (const seq of [
      'git\x09\r', // Tab completion + Enter
      '\x1b[A\r', // Up arrow history + Enter
      'pnpm testx\x7f\r', // Backspace edit + Enter
      'pnpm test\x1b[D\r', // Left arrow edit + Enter
      '\x1b[200~pnpm test\x1b[201~\r', // Bracketed paste + Enter
    ]) {
      // Evidence 1: OSC 133 primary prompt mark after Enter.
      const viaOsc = new UnsubmittedInputTracker()
      viaOsc.recordInput(seq)
      expect(viaOsc.hasUnsubmitted, `osc before prompt: ${JSON.stringify(seq)}`).toBe(true)
      viaOsc.notePrompt()
      expect(viaOsc.hasUnsubmitted, `osc after prompt: ${JSON.stringify(seq)}`).toBe(false)

      // Typing again after recovery re-dirties the line.
      viaOsc.recordInput('rm -rf ')
      expect(viaOsc.hasUnsubmitted).toBe(true)
      viaOsc.notePrompt()
      expect(viaOsc.hasUnsubmitted).toBe(true)

      // Evidence 2: foreground child ran (busy -> idle) with no user input in between.
      const viaBusy = new UnsubmittedInputTracker()
      viaBusy.recordInput(seq)
      viaBusy.noteIdle() // idle without having seen busy must not clear
      expect(viaBusy.hasUnsubmitted).toBe(true)
      viaBusy.noteBusy()
      expect(viaBusy.hasUnsubmitted).toBe(true)
      viaBusy.noteIdle()
      expect(viaBusy.hasUnsubmitted, `busy->idle: ${JSON.stringify(seq)}`).toBe(false)
    }

    // Prefilled/agent-typed line (markDirty) + user Enter + busy -> idle recovers cleanly.
    const prefilled = new UnsubmittedInputTracker()
    prefilled.markDirty()
    prefilled.recordInput('\r')
    expect(prefilled.hasUnsubmitted).toBe(true)
    prefilled.noteBusy()
    prefilled.noteIdle()
    expect(prefilled.hasUnsubmitted).toBe(false)
  })

  it('does not clear typeahead typed while busy, or Alt+Enter without submission', () => {
    const tracker = new UnsubmittedInputTracker()
    tracker.recordInput('\x1b[A\r')
    tracker.noteBusy()
    // User types ahead before the running command exits.
    tracker.recordInput('rm -rf ', { busy: true })
    tracker.noteIdle()
    tracker.notePrompt()
    expect(tracker.hasUnsubmitted).toBe(true)

    // Even typeahead with Enter while still busy cannot be cleared by the running command's exit.
    const typeaheadEnter = new UnsubmittedInputTracker()
    typeaheadEnter.recordInput('echo "unclosed\r', { busy: true })
    typeaheadEnter.noteIdle()
    typeaheadEnter.notePrompt()
    expect(typeaheadEnter.hasUnsubmitted).toBe(true)

    // Alt+Enter inserts a newline instead of submitting, so prompt/busy signals do not clear it.
    const altEnter = new UnsubmittedInputTracker()
    altEnter.recordInput('rm -rf \x1b\r')
    altEnter.notePrompt()
    altEnter.noteBusy()
    altEnter.noteIdle()
    expect(altEnter.hasUnsubmitted).toBe(true)
  })

  it('restores pre-busy state after an interactive program consumes keys, and keeps typeahead dirty', () => {
    // 1. Clean before vim -> keys inside alternate screen -> restored clean after exit.
    const vim = new UnsubmittedInputTracker()
    vim.noteBusy('vim')
    vim.recordInput('ihello\x1b:wq\r', { busy: true, alternateScreen: true })
    expect(vim.needsTtyModeProbe).toBe(false)
    vim.noteIdle()
    expect(vim.hasUnsubmitted).toBe(false)

    // 2. Dirty before program -> keys consumed in raw mode -> restored dirty after exit.
    const preDirty = new UnsubmittedInputTracker()
    preDirty.recordInput('rm -rf ')
    preDirty.noteBusy('less')
    preDirty.recordInput(' ', { busy: true })
    expect(preDirty.needsTtyModeProbe).toBe(true)
    const probeKey = preDirty.beginTtyModeProbe()!
    preDirty.finishTtyModeProbe(probeKey, true)
    preDirty.recordInput('q', { busy: true })
    preDirty.noteIdle()
    expect(preDirty.hasUnsubmitted).toBe(true)

    // 3. Stale probe result after program switches or exits is ignored.
    const stale = new UnsubmittedInputTracker()
    stale.noteBusy('less')
    stale.recordInput(' ', { busy: true })
    const oldKey = stale.beginTtyModeProbe()!
    stale.noteIdle()
    stale.recordInput('rm -rf ')
    stale.finishTtyModeProbe(oldKey, true)
    expect(stale.hasUnsubmitted).toBe(true)

    // 4. Switching foreground program mid-run invalidates cached raw mode.
    const switched = new UnsubmittedInputTracker()
    switched.noteBusy('less')
    switched.recordInput(' ', { busy: true })
    const lessKey = switched.beginTtyModeProbe()!
    switched.finishTtyModeProbe(lessKey, true)
    switched.noteBusy('sleep')
    switched.recordInput('rm -rf ', { busy: true })
    expect(switched.needsTtyModeProbe).toBe(true)
    const sleepKey = switched.beginTtyModeProbe()!
    switched.finishTtyModeProbe(sleepKey, false)
    switched.noteIdle()
    expect(switched.hasUnsubmitted).toBe(true)

    // 5. External ttyModes cache (`recordTtyMode`) avoids a probe on a subsequent single key.
    const cachedRaw = new UnsubmittedInputTracker()
    cachedRaw.noteBusy('less')
    cachedRaw.recordTtyMode(cachedRaw.currentProbeKey, true)
    cachedRaw.recordInput('q', { busy: true })
    expect(cachedRaw.needsTtyModeProbe).toBe(false)
    cachedRaw.noteIdle()
    expect(cachedRaw.hasUnsubmitted).toBe(false)

    // Stale external ttyModes reading after exit is ignored.
    const staleCached = new UnsubmittedInputTracker()
    staleCached.noteBusy('less')
    const key = staleCached.currentProbeKey
    staleCached.noteIdle()
    staleCached.recordInput('rm -rf ')
    staleCached.recordTtyMode(key, true)
    expect(staleCached.hasUnsubmitted).toBe(true)
  })
})

describe('verifyAndRunExisting and runAgentInExisting async guards (#12916)', () => {
  function makeTarget(overrides: Partial<ExistingRunTarget> = {}): ExistingRunTarget {
    return {
      info: {
        owner: null,
        exitCode: null,
        title: 'pwsh.exe',
        busy: false,
        waiting: null,
      },
      pty: { pid: 4242 },
      generation: 1,
      command: null,
      lineInput: new UnsubmittedInputTracker(),
      windowsBackground: new Set(),
      ...overrides,
    }
  }

  it('returns held cleanly on asks/you even if ownership was revoked during Windows sampling', async () => {
    const target = makeTarget()
    let ownershipRevoked = false
    let control: 'idle' | 'agent' | 'you' | 'asks' = 'agent'
    let finishSample: (() => void) | null = null
    let sampleCall = 0
    const execute = vi.fn(() => ({ kind: 'held' as const }))

    const pending = runAgentInExisting(
      {
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: 'C:\\work',
        command: 'echo hi',
        terminalId: 't1',
      },
      't1',
      {
        platform: 'win32',
        windowsProcesses: () => {
          sampleCall++
          if (sampleCall === 1) return Promise.resolve([])
          return new Promise((resolve) => {
            finishSample = () => resolve([])
          })
        },
        owned: () => {
          if (ownershipRevoked) throw new Error('AskFirst must not be thrown on held')
          return target
        },
        isLive: (live) => live === target,
        refreshInfo: () => {},
        controlKind: () => control,
        fail: (kind, message) => new Error(`${kind}:${message ?? ''}`),
        failure: (code, message) => ({ error: { code, message } }),
        agentAct: async (act) => ({ result: await act() }),
        execute,
      },
    )

    await vi.waitFor(() => expect(finishSample).not.toBeNull())
    // Simulate user takeover/asks + ownership revocation while sampling is in flight.
    control = 'asks'
    target.info.waiting = 'password'
    ownershipRevoked = true
    finishSample!()

    const answer = await pending
    expect(answer).toEqual({ result: { kind: 'held', waiting: 'password' } })
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns stopped when control turns idle and restarted when pty/generation swaps during sampling', async () => {
    // 1. Control becomes 'idle' -> stopped (throws ControlWait('stopped') in runAgentInExisting).
    {
      const target = makeTarget()
      let control: 'idle' | 'agent' | 'you' | 'asks' = 'agent'
      let finishSample: (() => void) | null = null
      const run = vi.fn(() => 'ran')
      const pending = verifyAndRunExisting(
        't1',
        () => target,
        undefined,
        {
          platform: 'win32',
          windowsProcesses: () =>
            new Promise((resolve) => {
              finishSample = () => resolve([])
            }),
          refreshInfo: () => {},
          isLive: (live) => live === target,
          controlKind: () => control,
        },
        run,
      )
      await vi.waitFor(() => expect(finishSample).not.toBeNull())
      control = 'idle'
      finishSample!()
      expect(await pending).toEqual({ kind: 'stopped', processes: [] })
      expect(run).not.toHaveBeenCalled()
    }

    // 2. Same pty reference check & generation check catches replacement during sampling.
    {
      const target = makeTarget()
      let finishSample: (() => void) | null = null
      const run = vi.fn(() => 'ran')
      const pending = verifyAndRunExisting(
        't1',
        () => target,
        undefined,
        {
          platform: 'win32',
          windowsProcesses: () =>
            new Promise((resolve) => {
              finishSample = () => resolve([])
            }),
          refreshInfo: () => {},
          isLive: (live) => live === target,
          controlKind: () => 'agent',
        },
        run,
      )
      await vi.waitFor(() => expect(finishSample).not.toBeNull())
      target.pty = { pid: 4242 }
      target.generation = 2
      finishSample!()
      expect(await pending).toEqual({ kind: 'restarted', processes: [] })
      expect(run).not.toHaveBeenCalled()
    }

    // 3. runAgentInExisting converts 'stopped' into ControlWait('stopped').
    {
      const target = makeTarget()
      let control: 'idle' | 'agent' | 'you' | 'asks' = 'agent'
      let sampleCall = 0
      let finishSample: (() => void) | null = null
      let caught: unknown = null
      const pending = runAgentInExisting(
        {
          kind: 'run',
          sessionId: 's1',
          agentId: 'claude-code',
          folder: 'C:\\work',
          command: 'echo hi',
          terminalId: 't1',
        },
        't1',
        {
          platform: 'win32',
          windowsProcesses: () => {
            sampleCall++
            if (sampleCall === 1) return Promise.resolve([])
            return new Promise((resolve) => {
              finishSample = () => resolve([])
            })
          },
          owned: () => target,
          isLive: (live) => live === target,
          refreshInfo: () => {},
          controlKind: () => control,
          fail: (kind, message) => new Error(`${kind}:${message ?? ''}`),
          failure: (code, message) => ({ error: { code, message } }),
          agentAct: async (act) => {
            try {
              return { result: await act() }
            } catch (error) {
              caught = error
              return { error: { code: 'stopped', message: 'stopped' } }
            }
          },
          execute: () => ({ kind: 'held' }),
        },
      )
      await vi.waitFor(() => expect(finishSample).not.toBeNull())
      control = 'idle'
      finishSample!()
      const answer = await pending
      expect(caught).toBeInstanceOf(ControlWait)
      expect((caught as ControlWait).reason).toBe('stopped')
      expect(answer).toEqual({ error: { code: 'stopped', message: 'stopped' } })
    }
  })
})
