// The line of a run of tool calls while they go on: what it names, what a screen reader hears of
// it, and how often a command's output draws it again.
import { Profiler } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { RunGroup } from '@renderer/features/session/entries/run-group'
import { applyLanguage } from '@renderer/lib/i18n'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores } from './fixtures'

const SESSION = 'running'

let guard: ReturnType<typeof mountGuard>
let commits = 0
let parents = 0

const command = (id: string, status: ToolEntry['status'], output = ''): ToolEntry => ({
  kind: 'tool',
  id,
  title: `Run ${id}`,
  toolKind: 'execute',
  status,
  content: output ? [{ type: 'markdown', markdown: output }] : [],
  locations: [],
  permission: null,
  permissionResult: null,
  rawInput: `pnpm ${id}`,
})

const thought = (id: string): ThreadEntry =>
  ({ kind: 'thought', id, markdown: '**Reading it**', streaming: true }) as ThreadEntry

function put(entries: ThreadEntry[]): void {
  useThreadsStore.setState({
    replicas: {
      [SESSION]: {
        state: {
          order: entries.map((entry) => entry.id),
          byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
        },
      },
    },
  } as never)
}

function Run({ ids, latest }: { ids: string[]; latest: boolean }) {
  parents++
  return (
    <TooltipProvider>
      <Profiler id="run" onRender={() => commits++}>
        <RunGroup
          sessionId={SESSION}
          entryIds={ids}
          signature={'t'.repeat(ids.length)}
          projectPath="/project"
          agentName="Agent"
          latest={latest}
        />
      </Profiler>
    </TooltipProvider>
  )
}

/** Shows a run and returns how to change it and what its line says. */
function show(entries: ThreadEntry[], latest = true) {
  put(entries)
  const ids = (list: ThreadEntry[]): string[] => list.map((entry) => entry.id)
  const view = render(<Run ids={ids(entries)} latest={latest} />, guard.rootOptions)
  const text = (selector: string): string => {
    const found = view.container.querySelector(selector)?.cloneNode(true) as HTMLElement | undefined
    // The sweeping light is a copy of the words.
    found?.querySelectorAll('.ui-tcc__glint').forEach((glint) => glint.remove())
    return found?.textContent ?? ''
  }
  return {
    line: () => text('.ui-tcc-group__title'),
    label: () => text('.ui-tcc-group__label'),
    said: () => text('.ui-tcc-group > [role="status"]'),
    title: () => view.container.querySelector('.ui-tcc-group__title'),
    change(next: ThreadEntry[], stillLatest = true) {
      act(() => put(next))
      view.rerender(<Run ids={ids(next)} latest={stillLatest} />)
    },
  }
}

beforeEach(() => {
  commits = 0
  parents = 0
  applyLanguage('en')
  seedStores()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useThreadsStore.setState({ replicas: {} })
  guard.restore()
})

describe('the line of a run that goes on (#9853)', () => {
  it('names the running command and how many are done, then sums up', () => {
    const run = show([command('lint', 'completed'), command('test', 'in_progress')])
    expect(run.label()).toBe('Run pnpm test')
    expect(run.line()).toContain('1 done')

    run.change([command('lint', 'completed'), command('test', 'completed')], false)
    expect(run.label()).toBe('Ran 2 commands')
    expect(run.line()).not.toContain('done')
  })

  it('names the one that started last, and the one left when that ends first', () => {
    const run = show([command('lint', 'in_progress'), command('test', 'in_progress')])
    expect(run.label()).toBe('Run pnpm test')
    run.change([command('lint', 'in_progress'), command('test', 'completed')])
    expect(run.label()).toBe('Run pnpm lint')
    // A call still being written has not started.
    run.change([
      command('lint', 'in_progress'),
      command('test', 'completed'),
      command('build', 'pending'),
    ])
    expect(run.label()).toBe('Run pnpm lint')
  })

  it('keeps the last command between two, without drawing the line anew', () => {
    const run = show([command('lint', 'completed'), command('test', 'in_progress')])
    const title = run.title()
    run.change([command('lint', 'completed'), command('test', 'completed')])
    expect(run.label()).toBe('Ran pnpm test')
    expect(run.line()).toContain('2 done')
    expect(run.title()).toBe(title)

    run.change([command('lint', 'completed'), command('test', 'completed'), thought('why')])
    expect(run.label()).toBe('Ran pnpm test · Reading it')
    expect(run.title()).toBe(title)

    run.change([
      command('lint', 'completed'),
      command('test', 'completed'),
      command('build', 'in_progress'),
    ])
    expect(run.label()).toBe('Run pnpm build')
    expect(run.title()).toBe(title)
  })

  it('counts failed and stopped commands apart from the done ones', () => {
    const run = show([
      command('lint', 'completed'),
      command('types', 'failed'),
      command('docs', 'cancelled'),
      command('test', 'in_progress'),
    ])
    expect(run.label()).toBe('Run pnpm test')
    expect(run.line()).toContain('1 done')
    expect(run.line()).toContain('1 failed')
  })

  it('says only that work started and what it came to', () => {
    const run = show([command('lint', 'completed'), command('test', 'in_progress')])
    const started = run.said()
    expect(started).not.toContain('pnpm')
    run.change([command('lint', 'completed'), command('test', 'completed')])
    expect(run.said()).toBe(started)
    run.change([
      command('lint', 'completed'),
      command('test', 'completed'),
      command('build', 'in_progress'),
    ])
    expect(run.said()).toBe(started)
    run.change(
      [command('lint', 'completed'), command('test', 'completed'), command('build', 'completed')],
      false,
    )
    expect(run.said()).toBe('Ran 3 commands')
  })

  it('is not drawn again by the output a command streams', () => {
    show([command('lint', 'completed'), command('test', 'in_progress')])
    const before = { commits, parents }
    for (let i = 1; i <= 200; i++) {
      act(() =>
        put([command('lint', 'completed'), command('test', 'in_progress', 'line\n'.repeat(i))]),
      )
    }
    expect({ commits, parents }).toEqual(before)
  })
})
