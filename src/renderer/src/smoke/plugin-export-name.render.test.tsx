// The name of a file a plugin made without one, which main takes only up to 200 characters (#10596).
import { beforeEach, expect, it, vi } from 'vitest'
import { safeName } from '@shared/file-name'
import { exportInFormat } from '@renderer/features/slots/export-slot'

const exportFile = vi.fn<(name: string, content: ArrayBuffer) => Promise<false>>(async () => false)
let name: string | undefined

beforeEach(() => {
  exportFile.mockClear()
  name = undefined
  Object.assign(window.kettu as unknown as Record<string, unknown>, {
    dialogs: { exportFile },
    agents: {
      request: async () => ({
        ok: true,
        content: [{ text: 'made' }],
        ...(name === undefined ? {} : { name }),
      }),
    },
  })
})

async function nameFor(title: string): Promise<string> {
  const plugin = { hostId: null, title: 'P', surface: { pluginId: 'p', missing: [] } }
  const entry = { id: 'file', key: 'p/file', label: 'File', plugin } as never
  exportFile.mockClear()
  exportInFormat(entry, { of: 'conversation', title, text: async () => 'text' })
  await vi.waitFor(() => expect(exportFile).toHaveBeenCalled())
  return exportFile.mock.calls[0]![0]
}

it('is the title, cut so that main takes it and keeps its extension', async () => {
  expect(await nameFor('Plan')).toBe('Plan.txt')
  for (const title of ['a'.repeat(200), '\u{1f642}'.repeat(100), `a${'\u{1f642}'.repeat(99)}`]) {
    const given = await nameFor(title)
    expect(given.length).toBeLessThanOrEqual(200)
    expect(given.isWellFormed()).toBe(true)
    // Main and the web client make it safe once more.
    expect(safeName(given, 'export.txt')).toBe(given)
    expect(given).toMatch(/\.txt$/)
  }
})

it('is what the plugin says when it says one', async () => {
  name = 'plan.html'
  expect(await nameFor('a'.repeat(200))).toBe('plan.html')
})
