import { describe, expect, it } from 'vitest'
import {
  ATTENTION_SETTING,
  attentionNotice,
  attentionNoticeCommand,
  attentionNoticeKey,
  attentionSoundScenario,
  attentionTarget,
} from './attention'
import type { HostAttention } from './remote/host-admin'

describe('attentionNotice and workflow task navigation (#6204)', () => {
  it('maps workflow task-needs-you and task-ended messages to in-window notices with task navigation', () => {
    const needsYou: HostAttention = {
      kind: 'task-needs-you',
      taskId: 't-abc123456789',
      sessionId: 'step-sess-1',
      title: 'Release workflow',
      body: 'Approve deployment step',
    }
    const notice = attentionNotice(needsYou)
    expect(notice).toEqual({
      kind: 'task-needs-you',
      taskId: 't-abc123456789',
      sessionId: 'step-sess-1',
      title: 'Release workflow',
      body: 'Approve deployment step',
    })
    expect(attentionNoticeKey(notice!)).toBe('task:t-abc123456789')
    expect(attentionNoticeCommand(notice!)).toEqual({
      kind: 'open-task',
      taskId: 't-abc123456789',
    })
    expect(attentionTarget(needsYou)).toEqual({
      key: attentionNoticeKey(notice!),
      command: attentionNoticeCommand(notice!),
    })
    expect(ATTENTION_SETTING[notice!.kind]).toBe('permission')
    expect(attentionSoundScenario(needsYou)).toBe('approval')

    const ended: HostAttention = {
      kind: 'task-ended',
      taskId: 't-xyz987654321',
      title: 'Nightly QA',
      body: 'Workflow completed',
    }
    const endedNotice = attentionNotice(ended, 'Mac Studio · Nightly QA')
    expect(endedNotice).toEqual({
      kind: 'task-ended',
      taskId: 't-xyz987654321',
      title: 'Mac Studio · Nightly QA',
      body: 'Workflow completed',
    })
    expect('sessionId' in endedNotice!).toBe(false)
    expect(attentionNoticeKey(endedNotice!)).toBe('task:t-xyz987654321')
    expect(attentionNoticeCommand(endedNotice!)).toEqual({
      kind: 'open-task',
      taskId: 't-xyz987654321',
    })
    expect(ATTENTION_SETTING[endedNotice!.kind]).toBe('turnEnded')
    expect(attentionSoundScenario(ended)).toBe('turnEnded')
  })

  it('preserves session attention notice mapping and open-session navigation payload', () => {
    const turnEnded: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'sess-1',
      title: 'Fix bug',
      body: 'Done',
    }
    const notice = attentionNotice(turnEnded)
    expect(notice).toEqual({
      kind: 'turn-ended',
      sessionId: 'sess-1',
      title: 'Fix bug',
      body: 'Done',
    })
    expect(attentionNoticeKey(notice!)).toBe('sess-1')
    expect(attentionNoticeCommand(notice!)).toEqual({
      kind: 'open-session',
      sessionId: 'sess-1',
    })
  })

  it('rejects malformed task/session notices and omits non-toast kinds', () => {
    expect(
      attentionNotice({
        kind: 'task-needs-you',
        taskId: '',
        title: 'Empty task id',
        body: 'Needs review',
      }),
    ).toBeNull()

    // Empty optional sessionId on a valid task notice is ignored rather than leaking an invalid id.
    const withoutBadSession = attentionNotice({
      kind: 'task-ended',
      taskId: 't-valid',
      sessionId: '',
      title: 'Build',
      body: 'Finished',
    })
    expect(withoutBadSession).toEqual({
      kind: 'task-ended',
      taskId: 't-valid',
      title: 'Build',
      body: 'Finished',
    })

    expect(
      attentionNotice({
        kind: 'routine-paused',
        agentId: 'claude-code',
        title: 'Routine paused',
        body: 'Limit reached',
      }),
    ).toBeNull()
    expect(
      attentionNotice({
        kind: 'plan-limit',
        agentId: 'claude-code',
        key: 'claude-5h',
        level: 'near',
        usedPercent: 80,
        title: 'Plan limit',
        body: '80% used',
      }),
    ).toBeNull()
  })

  it('clips oversized title and body consistently with attentionText', () => {
    const longTitle = 'A'.repeat(150)
    const longBody = 'B'.repeat(450)
    const notice = attentionNotice({
      kind: 'task-needs-you',
      taskId: 't-clip',
      title: longTitle,
      body: longBody,
    })
    expect(notice).not.toBeNull()
    expect(notice!.title).toHaveLength(120)
    expect(notice!.title.endsWith('…')).toBe(true)
    expect(notice!.body).toHaveLength(400)
    expect(notice!.body.endsWith('…')).toBe(true)
  })

  it('scopes notification targets and in-window notices by hostId so duplicate sessionIds stay distinct', () => {
    const hostA = 'a'.repeat(32)
    const hostB = 'b'.repeat(32)
    const msg: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'same-uuid',
      title: 'Finished',
      body: 'Done',
    }

    const targetA = attentionTarget(msg, hostA)
    const targetB = attentionTarget(msg, hostB)
    const targetLocal = attentionTarget(msg, null)
    expect(targetA).toEqual({
      key: `${hostA}:same-uuid`,
      command: { kind: 'open-session', sessionId: 'same-uuid', hostId: hostA },
    })
    expect(targetB).toEqual({
      key: `${hostB}:same-uuid`,
      command: { kind: 'open-session', sessionId: 'same-uuid', hostId: hostB },
    })
    expect(targetLocal).toEqual({
      key: 'same-uuid',
      command: { kind: 'open-session', sessionId: 'same-uuid' },
    })

    const noticeA = attentionNotice(msg, 'Box A · Finished', hostA)
    const noticeB = attentionNotice(msg, 'Box B · Finished', hostB)
    expect(noticeA).toMatchObject({ sessionId: 'same-uuid', hostId: hostA })
    expect(noticeB).toMatchObject({ sessionId: 'same-uuid', hostId: hostB })
    expect(attentionNoticeKey(noticeA!)).toBe(`${hostA}:same-uuid`)
    expect(attentionNoticeKey(noticeB!)).toBe(`${hostB}:same-uuid`)
    expect(attentionNoticeKey(noticeA!)).not.toBe(attentionNoticeKey(noticeB!))
    expect(attentionNoticeCommand(noticeA!)).toEqual({
      kind: 'open-session',
      sessionId: 'same-uuid',
      hostId: hostA,
    })
  })

  it('preserves sideSessionId on side-chat attention targets and notices with distinct dedup keys (#12214)', () => {
    const sideMsg: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'main-1',
      sideSessionId: 'side-1',
      title: 'Done: Why this approach?',
      body: 'Because the parser stays linear.',
    }
    const target = attentionTarget(sideMsg)
    expect(target).toEqual({
      key: 'side-1',
      command: { kind: 'open-session', sessionId: 'main-1', sideSessionId: 'side-1' },
    })

    const notice = attentionNotice(sideMsg)
    expect(notice).toMatchObject({
      sessionId: 'main-1',
      sideSessionId: 'side-1',
      kind: 'turn-ended',
    })
    expect(attentionNoticeKey(notice!)).toBe('side-1')
    expect(attentionNoticeCommand(notice!)).toEqual({
      kind: 'open-session',
      sessionId: 'main-1',
      sideSessionId: 'side-1',
    })
  })
})
