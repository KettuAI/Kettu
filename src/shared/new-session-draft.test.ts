import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import {
  matchesSubmittedNewSessionDraft,
  newSessionViewHost,
  resetNewSessionDraftOnDefaultAgentChange,
  resolveNewSessionDraftAgent,
  shouldClearNewSessionDraftOnCreate,
  type NewSessionDraftLike,
} from './new-session-draft'

const hostOf = (path: string): string | null => {
  const match = /^kettu-host:([0-9a-f]{32}):/.exec(path)
  return match?.[1] ?? null
}

describe('new-session-draft', () => {
  it('uses the updated default agent instead of a stale auto-populated draft agent', () => {
    const autoDraft: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'antigravity' as AgentId,
      projectPath: '/repo',
      noProject: false,
    }

    // Switching Default Agent to Codex takes effect immediately.
    expect(
      resolveNewSessionDraftAgent({
        draft: autoDraft,
        draftHost: null,
        nextHost: null,
        defaultAgentId: 'codex' as AgentId,
      }),
    ).toEqual({ agentId: 'codex' })

    // Switching Default Agent to "Ask each time" (null) takes effect immediately.
    expect(
      resolveNewSessionDraftAgent({
        draft: autoDraft,
        draftHost: null,
        nextHost: null,
        defaultAgentId: null,
      }),
    ).toEqual({ agentId: null })
  })

  it('preserves an explicitly chosen draft agent on the same host but resets across hosts', () => {
    const explicitDraft: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'claude-code' as AgentId,
      agentChosen: true,
      projectPath: '/repo',
      noProject: false,
    }

    expect(
      resolveNewSessionDraftAgent({
        draft: explicitDraft,
        draftHost: null,
        nextHost: null,
        defaultAgentId: 'codex' as AgentId,
      }),
    ).toEqual({ agentId: 'claude-code', agentChosen: true })

    // Cross-host navigation drops the previous host's explicit choice.
    expect(
      resolveNewSessionDraftAgent({
        draft: explicitDraft,
        draftHost: null,
        nextHost: '0123456789abcdef0123456789abcdef',
        defaultAgentId: 'codex' as AgentId,
      }),
    ).toEqual({ agentId: 'codex' })
  })

  it('resets cached drafts and eligible open panes when general.defaultAgent changes', () => {
    // Cached draft always clears its remembered agent while preserving project/noProject/hostId.
    const cached: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'antigravity' as AgentId,
      agentChosen: true,
      projectPath: null,
      noProject: true,
      hostId: null,
    }
    expect(
      resetNewSessionDraftOnDefaultAgentChange(cached, {
        hostId: null,
        changedHostId: null,
        draftEmpty: false,
        isCachedDraft: true,
      }),
    ).toEqual({
      kind: 'new',
      agentId: null,
      projectPath: null,
      noProject: true,
      hostId: null,
    })

    // Open pane with auto-default agent resets even when the user already typed prompt text.
    const openAuto: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'antigravity' as AgentId,
      projectPath: '/repo',
      noProject: false,
    }
    expect(
      resetNewSessionDraftOnDefaultAgentChange(openAuto, {
        hostId: null,
        changedHostId: null,
        draftEmpty: false,
        isCachedDraft: false,
      }),
    ).toEqual({
      kind: 'new',
      agentId: null,
      projectPath: '/repo',
      noProject: false,
    })

    // Open pane where the user clicked an agent but has no draft text resets to follow the new default.
    const openEmptyChosen: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'antigravity' as AgentId,
      agentChosen: true,
      projectPath: '/repo',
      noProject: false,
    }
    expect(
      resetNewSessionDraftOnDefaultAgentChange(openEmptyChosen, {
        hostId: null,
        changedHostId: null,
        draftEmpty: true,
        isCachedDraft: false,
      }),
    ).toEqual({
      kind: 'new',
      agentId: null,
      projectPath: '/repo',
      noProject: false,
    })

    // Open pane with BOTH an explicit pick and typed draft text keeps the user's explicit choice.
    expect(
      resetNewSessionDraftOnDefaultAgentChange(openEmptyChosen, {
        hostId: null,
        changedHostId: null,
        draftEmpty: false,
        isCachedDraft: false,
      }),
    ).toBe(openEmptyChosen)

    // Sub-session panes and other-host panes stay untouched.
    const subSession: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'antigravity' as AgentId,
      projectPath: '/repo',
      noProject: false,
      parentId: 'session-1',
    }
    expect(
      resetNewSessionDraftOnDefaultAgentChange(subSession, {
        hostId: null,
        changedHostId: null,
        draftEmpty: true,
        isCachedDraft: false,
      }),
    ).toBe(subSession)

    const remoteHost = '0123456789abcdef0123456789abcdef'
    expect(
      resetNewSessionDraftOnDefaultAgentChange(cached, {
        hostId: null,
        changedHostId: remoteHost,
        draftEmpty: true,
        isCachedDraft: true,
      }),
    ).toBe(cached)
  })

  it('clears newSessionDraft on regular session creation and matches background submissions', () => {
    expect(shouldClearNewSessionDraftOnCreate({}, false)).toBe(true)
    expect(shouldClearNewSessionDraftOnCreate({}, true)).toBe(false)
    expect(shouldClearNewSessionDraftOnCreate({ parentId: 'parent-1' }, false)).toBe(false)

    const remoteHost = '0123456789abcdef0123456789abcdef'
    const remoteProject = `kettu-host:${remoteHost}:/home/dev/repo`
    const remoteDraft: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'codex' as AgentId,
      agentChosen: true,
      projectPath: remoteProject,
      noProject: false,
    }
    const draftHost = newSessionViewHost(remoteDraft, null, hostOf)
    expect(draftHost).toBe(remoteHost)
    expect(
      matchesSubmittedNewSessionDraft(remoteDraft, draftHost, {
        projectPath: remoteProject,
        noProject: false,
        hostId: remoteHost,
      }),
    ).toBe(true)
    expect(
      matchesSubmittedNewSessionDraft(remoteDraft, draftHost, {
        projectPath: '/local/other',
        noProject: false,
        hostId: null,
      }),
    ).toBe(false)

    // Bot target drafts resolve host from the Bot ID and never collide with regular session creates.
    const remoteBotDraft: NewSessionDraftLike = {
      kind: 'new',
      agentId: 'codex' as AgentId,
      projectPath: '/local/other',
      noProject: false,
      botId: `kettu-host:${remoteHost}:bot-remote`,
    }
    expect(newSessionViewHost(remoteBotDraft, '/local/other', hostOf)).toBe(remoteHost)
    expect(
      matchesSubmittedNewSessionDraft(remoteBotDraft, remoteHost, {
        projectPath: '/local/other',
        noProject: false,
        hostId: remoteHost,
      }),
    ).toBe(false)

    const localBotDraft: NewSessionDraftLike = {
      kind: 'new',
      agentId: null,
      projectPath: remoteProject,
      noProject: false,
      botId: 'bot-local',
    }
    expect(newSessionViewHost(localBotDraft, remoteProject, hostOf)).toBeNull()
  })
})
