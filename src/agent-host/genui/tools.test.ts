import { describe, expect, it, vi } from 'vitest'
import { GenUiTools, RENDER_UI_TOOL, type GenUiAnswer } from './tools'

const CALLER = { sessionId: 'sess-1', project: '/tmp/proj', subagent: false }

const SAMPLE_SPEC = {
  subtitle: 'Adjust sizing',
  body: [
    {
      type: 'slider',
      label: 'Replicas',
      bind: 'replicas',
      min: 1,
      max: 8,
      step: 1,
    },
  ],
  footer: {
    actions: [
      {
        type: 'button',
        actionId: 'apply',
        label: 'Apply',
        behavior: 'submit',
        variant: 'primary',
      },
    ],
  },
}

describe('GenUiTools (render_ui)', () => {
  it('creates a passive card and returns immediately', async () => {
    const create = vi.fn(() => ({ entryId: 'g-1', status: 'active' as const }))
    const update = vi.fn()
    const tools = new GenUiTools({ create, update })

    const res = await tools.call(CALLER, RENDER_UI_TOOL, {
      title: 'Cluster sizing',
      spec: SAMPLE_SPEC,
      state: { replicas: 3 },
    })

    expect(res.isError).toBeFalsy()
    expect(create).toHaveBeenCalledOnce()
    expect(res.structuredContent).toMatchObject({
      ok: true,
      id: 'g-1',
      status: 'active',
      interaction: 'passive',
    })
  })

  it('waits on a blocking card and resolves with user submission', async () => {
    let settle!: (answer: GenUiAnswer) => void
    const answer = new Promise<GenUiAnswer>((resolve) => {
      settle = resolve
    })
    const tools = new GenUiTools({
      create: () => ({ entryId: 'g-2', status: 'waiting', answer }),
      update: () => null,
      callWaitMs: 5000,
    })

    const pending = tools.call(CALLER, RENDER_UI_TOOL, {
      title: 'Confirm deployment',
      interaction: 'blocking',
      spec: SAMPLE_SPEC,
      state: { replicas: 3 },
    })

    settle({
      kind: 'submitted',
      submission: {
        action: 'apply',
        state: { replicas: 5 },
        payload: { confirm: true },
        summary: '5 replicas',
        submittedAt: 1234,
      },
    })

    const res = await pending
    expect(res.isError).toBeFalsy()
    const contentText = res.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(contentText).toContain('state: {"replicas":5}')
    expect(contentText).toContain('payload: {"confirm":true}')
    expect(res.structuredContent).toMatchObject({
      ok: true,
      id: 'g-2',
      status: 'submitted',
      action: 'apply',
      state: { replicas: 5 },
      payload: { confirm: true },
      summary: '5 replicas',
    })
  })

  it('returns status waiting past callWaitMs and resumes waiting on the same id', async () => {
    let settle!: (answer: GenUiAnswer) => void
    const answer = new Promise<GenUiAnswer>((resolve) => {
      settle = resolve
    })
    const create = vi.fn(() => ({ entryId: 'g-3', status: 'waiting' as const, answer }))
    const update = vi.fn()
    const tools = new GenUiTools({ create, update, callWaitMs: 15 })

    const first = await tools.call(CALLER, RENDER_UI_TOOL, {
      title: 'Long form',
      interaction: 'blocking',
      spec: SAMPLE_SPEC,
      state: { replicas: 2 },
    })
    expect(first.isError).toBeFalsy()
    expect(first.structuredContent).toMatchObject({
      ok: true,
      id: 'g-3',
      status: 'waiting',
      waiting: true,
    })

    const resumed = tools.call(CALLER, RENDER_UI_TOOL, { id: 'g-3' })
    settle({ kind: 'dismissed' })
    const second = await resumed
    expect(second.isError).toBeFalsy()
    expect(second.structuredContent).toMatchObject({
      ok: true,
      id: 'g-3',
      status: 'dismissed',
      reason: 'dismissed',
    })
    expect(create).toHaveBeenCalledOnce()
    expect(update).not.toHaveBeenCalled()
  })

  it('updates an existing card in place with patchState', async () => {
    const update = vi.fn(() => ({
      entryId: 'g-1',
      status: 'active' as const,
      state: { replicas: 6 },
    }))
    const tools = new GenUiTools({ create: () => null, update })

    const res = await tools.call(CALLER, RENDER_UI_TOOL, {
      id: 'g-1',
      patchState: { replicas: 6 },
    })
    expect(res.isError).toBeFalsy()
    expect(update).toHaveBeenCalledWith('sess-1', 'g-1', { patchState: { replicas: 6 } })
    expect(res.structuredContent).toMatchObject({
      ok: true,
      id: 'g-1',
      status: 'active',
      state: { replicas: 6 },
      updated: true,
    })
  })

  it('rejects invalid spec or unknown arguments cleanly', async () => {
    const tools = new GenUiTools({ create: () => null, update: () => null })
    const badArg = await tools.call(CALLER, RENDER_UI_TOOL, { title: 'Hi', nope: 1 })
    expect(badArg.isError).toBe(true)

    const badSpec = await tools.call(CALLER, RENDER_UI_TOOL, {
      title: 'Hi',
      spec: { body: [{ type: 'script_tag' }] },
    })
    expect(badSpec.isError).toBe(true)
  })

  it('creates a Tier-2 sandboxed HTML card and rejects external script tags', async () => {
    const create = vi.fn(() => ({ entryId: 'g-html-1', status: 'active' as const }))
    const tools = new GenUiTools({ create, update: () => null })

    const ok = await tools.call(CALLER, RENDER_UI_TOOL, {
      mode: 'html',
      title: 'Bezier curve playground',
      html: '<svg width="200" height="120"></svg>',
      height: 320,
      state: { tension: 0.5 },
    })
    expect(ok.isError).toBeFalsy()
    expect(ok.structuredContent).toMatchObject({
      ok: true,
      id: 'g-html-1',
      mode: 'html',
      status: 'active',
    })
    expect(create).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ mode: 'html', height: 320 }),
    )

    const blocked = await tools.call(CALLER, RENDER_UI_TOOL, {
      mode: 'html',
      title: 'External script',
      html: '<script src="https://cdn.example.com/x.js"></script>',
    })
    expect(blocked.isError).toBe(true)
  })
})
