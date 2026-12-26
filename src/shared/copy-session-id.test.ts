import { describe, expect, it } from 'vitest'
import { copyableSessionId, copySessionIdWith } from './copy-session-id'

describe('copyableSessionId', () => {
  it('always returns Kettu session.id for regular sessions even when acpSessionId differs', () => {
    expect(copyableSessionId({ id: 'kettu-sess-1', acpSessionId: 'harness-acp-9' })).toBe(
      'kettu-sess-1',
    )
    expect(copyableSessionId({ id: 'kettu-sess-2', acpSessionId: null })).toBe('kettu-sess-2')
  })

  it('returns sessionId for started Bot chats and null for empty Bot chats', () => {
    expect(copyableSessionId({ id: 'chat-1', sessionId: 'bot-sess-1' })).toBe('bot-sess-1')
    expect(copyableSessionId({ id: 'chat-empty', sessionId: null })).toBeNull()
    expect(copyableSessionId({ id: 'chat-blank', sessionId: '   ' })).toBeNull()
  })

  it('handles raw session ID strings and nullish inputs safely', () => {
    expect(copyableSessionId('sess-raw-1')).toBe('sess-raw-1')
    expect(copyableSessionId('  sess-raw-2  ')).toBe('sess-raw-2')
    expect(copyableSessionId('   ')).toBeNull()
    expect(copyableSessionId(null)).toBeNull()
    expect(copyableSessionId(undefined)).toBeNull()
  })

  it('writes the resolved Kettu session ID to a fake clipboard and skips empty chats', () => {
    const clipboard: string[] = []
    const write = (text: string) => {
      clipboard.push(text)
    }

    expect(copySessionIdWith({ id: 'kettu-1', acpSessionId: 'acp-1' }, write)).toBe(true)
    expect(copySessionIdWith({ id: 'chat-1', sessionId: 'bot-s1' }, write)).toBe(true)
    expect(copySessionIdWith({ id: 'chat-empty', sessionId: null }, write)).toBe(false)
    expect(clipboard).toEqual(['kettu-1', 'bot-s1'])
  })

  it('strips kettu-host:<hostId>: prefix so remote copies always yield raw wire session IDs', () => {
    const hostA = 'a'.repeat(32)
    expect(copyableSessionId(`kettu-host:${hostA}:sess-shared`)).toBe('sess-shared')
    expect(
      copyableSessionId({ id: `kettu-host:${hostA}:sess-shared`, acpSessionId: 'acp-9' }),
    ).toBe('sess-shared')
    expect(copyableSessionId({ id: 'chat-1', sessionId: `kettu-host:${hostA}:bot-s1` })).toBe(
      'bot-s1',
    )
  })
})
