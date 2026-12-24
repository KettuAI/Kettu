import { describe, expect, it, vi } from 'vitest'
import type { PluginSystemEvent } from '@shared/plugin-system'
import { PluginSystem, type PluginSystemDeps } from './plugin-system'

const A = 'p00000000000a'
const B = 'p00000000000b'

function setup(over: Partial<PluginSystemDeps> = {}) {
  const taken = new Set<string>()
  const pressed = new Map<string, () => void>()
  const told: PluginSystemEvent[] = []
  const notices: { title: string; clicked(): void; close: ReturnType<typeof vi.fn> }[] = []
  const deps: PluginSystemDeps = {
    platform: 'darwin',
    supports: { notify: () => true, shortcuts: () => true },
    notify: ({ title }, { clicked }) => {
      const close = vi.fn()
      notices.push({ title, clicked, close })
      return { close }
    },
    openUrl: vi.fn(() => Promise.resolve()),
    openFile: vi.fn(() => Promise.resolve()),
    clipboard: {
      readText: () => Promise.resolve('held'),
      writeText: vi.fn(() => Promise.resolve()),
      has: () => Promise.resolve(false),
    },
    registry: {
      register: (accelerator, run) => {
        if (taken.has(accelerator)) return false
        pressed.set(accelerator, run)
        return true
      },
      unregister: (accelerator) => void pressed.delete(accelerator),
      isRegistered: (accelerator) => pressed.has(accelerator),
    },
    ownShortcuts: () => ({
      overrides: {},
      toggleWindow: 'Mod+Shift+Space',
      captureArea: '',
      stop: 'Control+Alt+Escape',
    }),
    tell: (event) => told.push(event),
    showKettu: vi.fn(),
    ...over,
  }
  const system = new PluginSystem(deps)
  const hold = (pluginId: string, accelerator: string) =>
    system.run({ kind: 'shortcut-register', pluginId, accelerator })
  return { system, deps, taken, pressed, told, notices, hold }
}

describe('what main does for a plugin', () => {
  it('refuses what is not a call, and never opens another scheme', async () => {
    const { system, deps } = setup()
    for (const call of [
      null,
      { kind: 'open-url', url: 'file:///etc/passwd' },
      { kind: 'open-url', url: 'javascript:alert(1)' },
      { kind: 'exec', path: '/bin/sh' },
      { kind: 'open-file', path: '/project/a.txt' },
    ]) {
      expect(await system.run(call)).toMatchObject({ ok: false })
    }
    expect(deps.openUrl).not.toHaveBeenCalled()
    expect(deps.openFile).not.toHaveBeenCalled()
  })

  it('says only that it cannot open a file the opener refused', async () => {
    const { system } = setup({
      openFile: () => Promise.reject(new Error('/project/run.command is executable')),
    })
    const call = { kind: 'open-file', path: '/project/run.command', root: '/project' }
    const answer = await system.run(call)
    expect(answer).toMatchObject({ ok: false })
    expect(JSON.stringify(answer)).toContain('never a program')
  })

  it('does not hand over what a password manager copied', async () => {
    const { system } = setup({
      clipboard: {
        readText: () => Promise.resolve('hunter2'),
        writeText: () => Promise.resolve(),
        has: (format) => Promise.resolve(format.includes('ConcealedType')),
      },
    })
    const answer = await system.run({ kind: 'clipboard-read' })
    expect(answer).toMatchObject({ ok: false })
    expect(JSON.stringify(answer)).not.toContain('hunter2')
  })

  it('refuses a combination that Kettu, another app or another plugin has', async () => {
    const { hold, taken, pressed, told } = setup()
    taken.add('Alt+Cmd+T')
    expect(await hold(A, 'Mod+Shift+Space')).toMatchObject({ ok: false })
    expect(await hold(A, 'Mod+Alt+T')).toMatchObject({ ok: false })
    expect(await hold(A, 'Mod+Shift+L')).toEqual({ ok: true, value: null })
    expect(await hold(A, 'Mod+Shift+L')).toEqual({ ok: true, value: null })
    expect(await hold(B, 'Mod+Shift+L')).toMatchObject({ ok: false })
    expect(pressed.size).toBe(1)
    pressed.values().next().value!()
    expect(told).toEqual([{ kind: 'shortcut', pluginId: A, accelerator: 'Mod+Shift+L' }])
  })

  it('frees the combinations of a plugin that stopped, and all of them with the host', async () => {
    const { system, hold, pressed } = setup()
    await hold(A, 'Mod+Shift+L')
    await hold(A, 'Mod+Shift+U')
    await hold(B, 'Mod+Shift+Alt+J')
    await system.run({ kind: 'shortcut-unregister', pluginId: A })
    expect(pressed.size).toBe(1)
    expect(await hold(B, 'Mod+Shift+L')).toMatchObject({ ok: true })
    system.hostStopped()
    expect(pressed.size).toBe(0)
  })

  it('tells the plugin of a click it answers, and brings Kettu forward for another', async () => {
    const { system, deps, notices, told } = setup()
    const call = { kind: 'notify', pluginId: A, plugin: 'Mail', id: 'n', title: 'One', body: '' }
    expect(await system.run({ ...call, answers: true })).toEqual({ ok: true, value: true })
    expect(await system.run({ ...call, title: 'Two', answers: false })).toMatchObject({ ok: true })
    // The second took the place of the first, which has the same id.
    expect(notices[0]!.close).toHaveBeenCalled()
    notices[1]!.clicked()
    expect(told).toEqual([])
    expect(deps.showKettu).toHaveBeenCalledOnce()
    await system.run({ ...call, answers: true })
    notices[2]!.clicked()
    expect(told).toEqual([{ kind: 'notification-clicked', pluginId: A, id: 'n' }])
  })

  it('asks for the user’s choice by the plugin and its kind', async () => {
    const kinds: (string | null)[] = []
    const { system } = setup({
      notify: ({ kind }) => {
        kinds.push(kind)
        return null
      },
    })
    const call = { kind: 'notify', pluginId: A, plugin: 'Mail', id: 'n', title: 'One', body: '' }
    await system.run({ ...call, answers: true, noticeKind: 'new-mail' })
    await system.run({ ...call, answers: true })
    expect(kinds).toEqual([`${A}/new-mail`, null])
  })

  it.each([
    [10, 0],
    [15, 0],
    [19, 0],
    [20, 1],
    [21, 1],
  ])('with %i notifications sent, the next closes only the oldest %i', async (sent, closed) => {
    const { system, notices } = setup()
    const show = (pluginId: string, id: number) =>
      system.run({
        kind: 'notify',
        pluginId,
        plugin: 'Mail',
        id: `n${id}`,
        title: `${pluginId} ${id}`,
        body: '',
        answers: true,
      })
    await show(B, 0)
    for (let id = 1; id <= sent; id++) await show(A, id)
    const before = notices.filter(({ close }) => close.mock.calls.length > 0)
    // Those over the cap already went one by one, oldest first.
    const gone = Math.max(0, sent - 20)
    expect(before).toEqual(notices.slice(1, 1 + gone))
    await show(A, sent + 1)
    const after = notices.filter(({ close }) => close.mock.calls.length > 0)
    expect(after).toEqual(notices.slice(1, 1 + gone + closed))
  })

  it('says when the user keeps notifications away', async () => {
    const { system } = setup({ notify: () => null })
    const call = { kind: 'notify', pluginId: A, plugin: 'Mail', id: 'n', title: 'One', body: '' }
    expect(await system.run({ ...call, answers: true })).toEqual({ ok: true, value: false })
  })
})
