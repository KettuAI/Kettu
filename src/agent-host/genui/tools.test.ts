import { describe, expect, it, vi } from 'vitest'
import { GenUiTools, RENDER_UI_TOOL } from './tools'

const CALLER = { sessionId: 's1', project: '/work/app' }

describe('GenUiTools HTML preview validation (#12210)', () => {
  it('rejects external frame, embed, and object bypasses on create and update while permitting srcdoc', async () => {
    const create = vi.fn(() => ({ entryId: 'g1', status: 'active' as const }))
    const update = vi.fn(() => ({ entryId: 'g1', status: 'active' as const, state: {} }))
    const tools = new GenUiTools({ create, update })

    const blocked = [
      '<iframe src="https://example.com"></iframe>',
      '<iframe/src="https://example.com"></iframe>',
      '<iframe title=a\'b src="https://example.com"></iframe>',
      '<frame src="https://example.com">',
      '<embed src="https://example.com/a.svg">',
      '<object data="https://example.com/a.pdf"></object>',
      '<object/data="https://example.com/a.pdf"></object>',
    ]
    for (const html of blocked) {
      const created = await tools.call(CALLER, RENDER_UI_TOOL, {
        title: 'Card',
        mode: 'html',
        html,
      })
      expect(created.isError, `expected create refusal for ${html}`).toBe(true)

      const updated = await tools.call(CALLER, RENDER_UI_TOOL, {
        id: 'g1',
        html,
      })
      expect(updated.isError, `expected update refusal for ${html}`).toBe(true)
    }
    expect(create).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()

    const allowed = await tools.call(CALLER, RENDER_UI_TOOL, {
      title: 'Inline Card',
      mode: 'html',
      html: '<iframe srcdoc="<p>Hello</p>"></iframe>',
    })
    expect(allowed.isError).toBeUndefined()
    expect(create).toHaveBeenCalledTimes(1)
  })
})
