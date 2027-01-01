import { describe, expect, it, vi } from 'vitest'
import type { Caller } from '../artifacts/tools'
import { callLinkTool } from './links'
import type { ToolSession } from './types'

const session = (id: string, sideOf?: string): ToolSession => ({
  id,
  title: id,
  agentId: 'codex',
  status: 'running',
  updatedAt: 1,
  createdAt: 1,
  parentId: null,
  startedBy: null,
  archived: false,
  projectPath: '/repo',
  origin: 'user',
  ...(sideOf ? { sideOf } : {}),
})

function suite(linked = false) {
  const link = vi.fn<(id: string, url: string, on: boolean) => boolean>(() => linked)
  const info = vi.fn((id: string) =>
    id === 'main' ? session('main') : id === 'side' ? session('side', 'main') : null,
  )
  return { deps: { info, link }, link }
}

const caller = (over: Partial<Caller> = {}): Caller => ({
  sessionId: 'main',
  project: '/repo',
  ...over,
})

const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return 'none'
}

describe('link tools', () => {
  it('links and unlinks on the caller session, by the canonical URL', () => {
    const { deps, link } = suite()
    const linked = callLinkTool(deps, caller(), 'link_issue', { url: 'KettuAI/Kettu#011770' })
    expect(link).toHaveBeenLastCalledWith(
      'main',
      'https://github.com/KettuAI/Kettu/issues/11770',
      true,
    )
    expect(linked.structuredContent).toEqual({
      url: 'https://github.com/KettuAI/Kettu/issues/11770',
      already_linked: false,
    })
    const unlinked = callLinkTool(deps, caller(), 'unlink_pull_request', {
      url: 'https://github.com/KettuAI/Kettu/pull/14000/files',
    })
    expect(link).toHaveBeenLastCalledWith(
      'main',
      'https://github.com/KettuAI/Kettu/pull/14000',
      false,
    )
    expect(unlinked.structuredContent).toEqual({
      url: 'https://github.com/KettuAI/Kettu/pull/14000',
      was_linked: false,
    })
  })

  it('reports a repeat link instead of failing', () => {
    const { deps } = suite(true)
    const out = callLinkTool(deps, caller(), 'link_pull_request', {
      url: 'https://github.com/KettuAI/Kettu/pull/1',
    })
    expect(out.structuredContent).toEqual({
      url: 'https://github.com/KettuAI/Kettu/pull/1',
      already_linked: true,
    })
  })

  it('links from a side chat to the session it is beside', () => {
    const { deps, link } = suite()
    callLinkTool(deps, caller({ sessionId: 'side' }), 'link_issue', { url: 'o/r#2' })
    expect(link).toHaveBeenCalledWith('main', 'https://github.com/o/r/issues/2', true)
  })

  it('refuses connections from outside Kettu, subagents and sessions Kettu does not list', () => {
    const { deps, link } = suite()
    const external = { external: {} as NonNullable<Caller['external']> }
    expect(code(() => callLinkTool(deps, caller(external), 'link_issue', { url: 'o/r#1' }))).toBe(
      'not_allowed',
    )
    expect(
      code(() => callLinkTool(deps, caller({ subagent: true }), 'unlink_issue', { url: 'o/r#1' })),
    ).toBe('not_allowed')
    expect(
      code(() => callLinkTool(deps, caller({ sessionId: 'gone' }), 'link_issue', { url: 'o/r#1' })),
    ).toBe('not_allowed')
    expect(link).not.toHaveBeenCalled()
  })

  it('refuses a link of the other kind, a stack and anything not on GitHub', () => {
    const { deps, link } = suite()
    const run = (name: 'link_issue' | 'link_pull_request', url: unknown) =>
      code(() => callLinkTool(deps, caller(), name, { url }))
    expect(run('link_issue', 'https://github.com/o/r/pull/1')).toBe('invalid')
    expect(run('link_pull_request', 'https://github.com/o/r/issues/1')).toBe('invalid')
    expect(run('link_issue', 'https://github.com/o/r/stacks/1')).toBe('invalid')
    expect(run('link_issue', 'https://example.com/o/r/issues/1')).toBe('invalid')
    expect(run('link_issue', 7)).toBe('invalid')
    expect(run('link_issue', `o/r#${'1'.repeat(500)}`)).toBe('invalid')
    expect(link).not.toHaveBeenCalled()
  })
})
