// What a plugin's action answers goes into the draft it was asked about, and never over what the
// user wrote while it worked.
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { onAppEvent } from '@renderer/app/events'
import { Toaster } from '@renderer/components/ui/toast'
import type { ComposerEditorHandle } from '@renderer/features/session/composer/editor'
import { clearDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { usePromptBox } from '@renderer/features/session/composer/use-prompt-box'
import { useComposerItems } from '@renderer/features/slots/composer-items'
import { draftPlace } from '@renderer/features/slots/draft-place'
import { useSlotActions } from '@renderer/features/slots/slot-actions'
import { applyLanguage } from '@renderer/lib/i18n'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'

let before: Element[] = []
/** The buttons of the toasts on the page, less those an earlier test left to time out. */
const offers = (name: string) =>
  screen
    .queryAllByRole('button', { name })
    .filter((button) => !before.includes(button.closest('[data-toast-id]')!))
const press = (name: string): void => void fireEvent.click(offers(name)[0]!)

let answers: ((result: unknown) => void)[] = []
let requests: Array<{ hostId: string | null; method: string; params: unknown }> = []

const plugin = {
  pluginId: 'p',
  name: 'p',
  title: 'Shout',
  titles: {},
  icon: null,
  revision: '1',
  views: [],
  panes: [],
  actions: [],
  missing: [],
}
const source = (slot: 'composer.action' | 'menu.item') => ({
  decl: { slot, id: slot, title: { en: 'Shout it' } },
  plugin,
  offered: false,
})

/** An editor that keeps its text, and every text it was given. */
function fakeEditor(first: string) {
  let text = first
  let marks = 0
  const handle = {
    text: () => text,
    selection: () => ({ from: text.length, to: text.length }),
    setText: (next: string) => void (text = next),
    openDraft: (next: string) => void (text = next),
    undoMark: () => ++marks,
    focus: () => {},
  } as unknown as ComposerEditorHandle
  return { handle, marks: () => marks }
}

function openBox(
  draft: string,
  options: {
    sessionId?: string | null
    projectPath?: string | null
    noProject?: boolean
    hostId?: string | null
  } = {},
) {
  const editor = fakeEditor(readDraft(draft))
  const hook = renderHook(
    ({
      draft,
      sessionId = null,
      projectPath = null,
      noProject = false,
      hostId = null,
    }: {
      draft: string
      sessionId?: string | null
      projectPath?: string | null
      noProject?: boolean
      hostId?: string | null
    }) => {
      const box = usePromptBox({
        draft,
        sessionId,
        projectPath,
        noProject,
        hostId,
        disabled: false,
      })
      const buttons = useSlotActions('composer.action', { ...draftPlace(box), facts: {} })
      return { box, buttons, menu: useComposerItems(box) }
    },
    { initialProps: { draft, ...options } },
  )
  const attach = (): void => {
    hook.result.current.box.editor.current = editor.handle
  }
  attach()
  const type = (text: string): void =>
    act(() => {
      editor.handle.setText(text)
      hook.result.current.box.changed(text, text.length)
    })
  const leave = (): void => {
    hook.result.current.box.editor.current = null
    hook.unmount()
  }
  return { ...hook, type, leave, text: editor.handle.text, marks: editor.marks }
}

const answer = (result: object): Promise<void> =>
  act(async () => answers.shift()!({ ok: true, ...result }))

beforeEach(() => {
  applyLanguage('en')
  answers = []
  requests = []
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = {
    request: (method: string, params: unknown) =>
      new Promise((resolve) => {
        requests.push({ hostId: null, method, params })
        if (method === 'plugins.slotRun') answers.push(resolve)
      }),
  }
  api.hosts = {
    request: (hostId: string, method: string, params: unknown) =>
      new Promise((resolve) => {
        requests.push({ hostId, method, params })
        if (method === 'plugins.slotRun') answers.push(resolve)
      }),
  }
  const slots = {
    'composer.action': [source('composer.action')],
    'menu.item': [source('menu.item')],
  }
  const hostEntry = {
    plugins: [plugin],
    settings: [],
    installed: ['p'],
    names: {},
    slots,
    loaded: true,
  }
  usePluginSurfacesStore.setState({
    byHost: {
      '': hostEntry,
      '0123456789abcdef0123456789abcdef': hostEntry,
    },
  } as never)
  render(<Toaster />)
  before = [...document.querySelectorAll('[data-toast-id]')]
})

afterEach(() => {
  cleanup()
  clearDraft('a')
  clearDraft('b')
})

describe.each(['button', 'menu'])('an answer to the %s that replaces the draft (#10101)', (way) => {
  const click = ({ result }: ReturnType<typeof openBox>): void =>
    act(() => {
      const { buttons, menu } = result.current
      if (way === 'button') buttons[0]!.open()
      else menu.pick(menu.section!.rows[0]!.id)
    })

  it('takes its place while it is what was asked about', async () => {
    const box = openBox('a')
    box.type('first')
    click(box)
    await answer({ replace: 'FIRST' })
    expect(box.text()).toBe('FIRST')
    expect(readDraft('a')).toBe('FIRST')
    expect(offers('Replace')).toEqual([])
  })

  it('waits for the user once the draft has changed', async () => {
    const box = openBox('a')
    box.type('first')
    click(box)
    box.type('first + new work')
    await answer({ replace: 'FIRST' })
    expect(box.text()).toBe('first + new work')
    expect(readDraft('a')).toBe('first + new work')
    expect(offers('Replace')).toHaveLength(1)

    press('Replace')
    expect(box.text()).toBe('FIRST')
    // An undo step of its own.
    expect(box.marks()).toBe(2)
  })

  it('puts an insertion at the caret all the same', async () => {
    const box = openBox('a')
    box.type('first')
    click(box)
    box.type('first + new work')
    await answer({ insert: '!' })
    expect(box.text()).toBe('first + new work!')
    expect(offers('Replace')).toEqual([])
  })
})

describe('an answer that comes once its box has gone (#10101)', () => {
  it('leaves what was written in the draft since, and can be undone', async () => {
    const box = openBox('a')
    box.type('first')
    act(() => box.result.current.buttons[0]!.open())
    box.leave()
    writeDraft('a', 'first + new work')
    await answer({ replace: 'FIRST' })
    expect(readDraft('a')).toBe('first + new work')

    const written: string[] = []
    const stop = onAppEvent((event) => {
      if (event.kind === 'draft-written') written.push(event.draft)
    })
    press('Replace')
    expect(readDraft('a')).toBe('FIRST')
    press('Undo')
    expect(readDraft('a')).toBe('first + new work')
    expect(written).toEqual(['a', 'a'])
    stop()
  })

  it('goes into its own draft, not the one the box shows by then', async () => {
    writeDraft('b', 'other')
    const box = openBox('a')
    box.type('first')
    act(() => box.result.current.buttons[0]!.open())
    box.rerender({ draft: 'b' })
    expect(box.text()).toBe('other')
    await answer({ insert: '!' })
    expect(readDraft('a')).toBe('first!')
    expect(readDraft('b')).toBe('other')
    expect(box.text()).toBe('other')
  })
})

describe('New session chosen project on composer actions (#10951)', () => {
  const remoteHostId = '0123456789abcdef0123456789abcdef'

  it('sends the chosen project on click only, stripping remote host prefixes, and omits it without a project or in an open session', async () => {
    const box = openBox('a', { projectPath: '/work/alpha' })
    box.type('draft text')
    // Switching projects does not notify plugins by itself.
    box.rerender({ draft: 'a', projectPath: '/work/beta' })
    expect(requests.filter((r) => r.method === 'plugins.slotRun')).toEqual([])

    // Clicking button in New session sends the currently chosen project.
    act(() => box.result.current.buttons[0]!.open())
    expect(requests.filter((r) => r.method === 'plugins.slotRun').at(-1)?.params).toMatchObject({
      subject: { kind: 'draft', text: 'draft text', projectPath: '/work/beta' },
    })
    await answer({})

    // Clicking composer menu item with a project on another computer strips the host prefix and routes to that host.
    box.rerender({
      draft: 'a',
      hostId: remoteHostId,
      projectPath: `kettu-host:${remoteHostId}:/srv/remote-app`,
    })
    act(() => {
      const { menu } = box.result.current
      menu.pick(menu.section!.rows[0]!.id)
    })
    expect(requests.filter((r) => r.method === 'plugins.slotRun').at(-1)).toMatchObject({
      hostId: remoteHostId,
      params: { subject: { kind: 'draft', text: 'draft text', projectPath: '/srv/remote-app' } },
    })
    await answer({})

    // No project (scratch) or null projectPath or open session: no projectPath sent.
    for (const props of [
      { draft: 'a', projectPath: '/tmp/scratch', noProject: true },
      { draft: 'a', projectPath: null, noProject: false },
      { draft: 'a', sessionId: 's1', projectPath: '/work/beta', noProject: false },
    ]) {
      box.rerender(props)
      act(() => box.result.current.buttons[0]!.open())
      const last = requests.filter((r) => r.method === 'plugins.slotRun').at(-1)?.params as {
        subject: Record<string, unknown>
      }
      expect(last.subject).not.toHaveProperty('projectPath')
      await answer({})
    }
  })
})
