import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hasSafeThemeFlag,
  isSafeThemeInput,
  THEME_INCIDENT_THRESHOLD,
  THEME_STABILITY_MS,
  themeHealthFile,
  ThemeSafeModeGuard,
} from './theme-safe-mode'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-safe-theme-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('theme-safe-mode', () => {
  it('recognizes safe-mode launch flags and keyboard shortcuts', () => {
    expect(hasSafeThemeFlag(['kettu', '--safe-theme'])).toBe(true)
    expect(hasSafeThemeFlag(['kettu', '--safe-mode'])).toBe(true)
    expect(hasSafeThemeFlag(['kettu', '--safe-theme=1'])).toBe(true)
    expect(hasSafeThemeFlag(['kettu', '--safe-theme=false'])).toBe(false)
    expect(hasSafeThemeFlag(['kettu'])).toBe(false)

    expect(
      isSafeThemeInput(
        {
          type: 'keyDown',
          key: 't',
          code: 'KeyT',
          meta: true,
          control: false,
          alt: true,
          shift: true,
        },
        'darwin',
      ),
    ).toBe(true)
    expect(
      isSafeThemeInput(
        {
          type: 'keyDown',
          key: 'T',
          code: 'KeyT',
          meta: false,
          control: true,
          alt: true,
          shift: true,
        },
        'win32',
      ),
    ).toBe(true)
    expect(
      isSafeThemeInput(
        {
          type: 'keyDown',
          key: 't',
          code: 'KeyT',
          meta: true,
          control: false,
          alt: false,
          shift: true,
        },
        'darwin',
      ),
    ).toBe(false)
  })

  it('starts in safe mode without resetting user setting when launched with --safe-theme', () => {
    const file = themeHealthFile(makeTempDir())
    const guard = new ThemeSafeModeGuard({ file })
    const decision = guard.evaluateLaunch({
      chosenId: 'retro-terminal',
      chosenName: 'Retro Terminal',
      flag: true,
    })
    expect(decision.resetChosenToBuiltin).toBe(false)
    expect(decision.safeMode).toEqual({
      active: true,
      reason: 'flag',
      themeId: 'retro-terminal',
      themeName: 'Retro Terminal',
    })
  })

  it('falls back to built-in theme and names offender after repeated crashes right after apply', () => {
    let clock = 1_000_000
    const file = themeHealthFile(makeTempDir())

    // Run 1: apply theme, then crash immediately (unclean exit).
    const run1 = new ThemeSafeModeGuard({ file, now: () => clock })
    run1.evaluateLaunch({ chosenId: 'broken-theme', chosenName: 'Broken Theme', flag: false })
    clock += 2_000
    expect(run1.noteIncident('crash')).toBeNull()

    // Run 2: launch again; persisted incident + second crash reaches threshold and triggers fallback.
    clock += 5_000
    const run2 = new ThemeSafeModeGuard({ file, now: () => clock })
    const launch2 = run2.evaluateLaunch({
      chosenId: 'broken-theme',
      chosenName: 'Broken Theme',
      flag: false,
    })
    expect(launch2.resetChosenToBuiltin).toBe(false)
    clock += 1_500
    const fallback = run2.noteIncident('crash')
    expect(fallback).toEqual({
      active: true,
      reason: 'crash',
      themeId: 'broken-theme',
      themeName: 'Broken Theme',
    })

    // Run 3: next launch reads persisted fallback and reports the offending theme.
    clock += 3_000
    const run3 = new ThemeSafeModeGuard({ file, now: () => clock })
    const launch3 = run3.evaluateLaunch({
      chosenId: 'broken-theme',
      chosenName: 'Broken Theme',
      flag: false,
    })
    expect(launch3.resetChosenToBuiltin).toBe(true)
    expect(launch3.safeMode).toEqual({
      active: true,
      reason: 'crash',
      themeId: 'broken-theme',
      themeName: 'Broken Theme',
    })
  })

  it('triggers fallback on next launch after repeated sudden process exits within stability window', () => {
    let clock = 2_000_000
    const file = themeHealthFile(makeTempDir())

    for (let i = 0; i < THEME_INCIDENT_THRESHOLD; i++) {
      const guard = new ThemeSafeModeGuard({ file, now: () => clock })
      const decision = guard.evaluateLaunch({
        chosenId: 'bad-hang',
        chosenName: 'Bad Hang',
        flag: false,
      })
      expect(decision.resetChosenToBuiltin).toBe(false)
      // Simulate unclean process termination without markHealthy() or markCleanExit().
      clock += 3_000
    }

    const recovery = new ThemeSafeModeGuard({ file, now: () => clock })
    const decision = recovery.evaluateLaunch({
      chosenId: 'bad-hang',
      chosenName: 'Bad Hang',
      flag: false,
    })
    expect(decision.resetChosenToBuiltin).toBe(true)
    expect(decision.safeMode?.themeName).toBe('Bad Hang')
  })

  it('resets incident tracking once the theme stays healthy past the stability window', () => {
    let clock = 3_000_000
    const file = themeHealthFile(makeTempDir())
    const guard = new ThemeSafeModeGuard({ file, now: () => clock })
    guard.evaluateLaunch({ chosenId: 'frosted-glass', chosenName: 'Frosted Glass', flag: false })
    clock += THEME_STABILITY_MS + 1_000
    guard.markHealthy()
    expect(guard.noteIncident('hang')).toBeNull()
    guard.markCleanExit()

    const next = new ThemeSafeModeGuard({ file, now: () => clock + 5_000 })
    const launch = next.evaluateLaunch({
      chosenId: 'frosted-glass',
      chosenName: 'Frosted Glass',
      flag: false,
    })
    expect(launch.safeMode).toBeNull()
    expect(launch.resetChosenToBuiltin).toBe(false)
  })
})
