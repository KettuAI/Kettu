import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
import { AgentRequestError } from './connection'
import { HostError } from './errors'
import { setLocale, t } from './i18n'
import { resumeFailure } from './resume-failure'

const ID = '0f4e5030-4290-4c1e-9429-503503429401'

const said = (message: string, code: number | null = null, data?: unknown) =>
  new AgentRequestError('agent_error', message, code, data)

beforeAll(() => setLocale('en'))

describe('resumeFailure', () => {
  it.each<[AgentId, AgentRequestError]>([
    ['claude-code', said(`No conversation found with session ID: ${ID}`, -32002)],
    ['claude-code~2', said(`exited with code 1\nNo conversation found with session ID: ${ID}`)],
    ['codex', said(`no rollout found for thread id ${ID}`, -32002)],
    ['codex', said(`thread not found: ${ID}`, -32002)],
    ['opencode', said('Not here', -32002, { status: 404, tag: 'SessionNotFoundError' })],
    ['pi', said(`Pi has no session ${ID}`, -32002)],
    ['pi', said(`Pi did not start: No session found matching '${ID}'`, -32002)],
    ['cline', said(`No session ${ID}`, -32002)],
    ['deepseek', said(`session "${ID}" not found`, -32603)],
    ['gemini', said('Resource not found', -32002, { uri: ID })],
    ['gemini', said(`Session not found: ${ID}`, -32603)],
    ['fake-agent', said(`Resource not found: ${ID}`, -32002)],
  ])('%s says it does not have the session: %s', (agent, error) => {
    expect(resumeFailure(agent, ID, error)).toBe('missing')
  })

  it.each<unknown>([
    new AgentRequestError('auth_required', 'Sign in'),
    new AgentRequestError('closed', 'The agent connection closed'),
    new HostError('agent_unavailable', 'The agent did not start'),
    said('fetch failed: connect ECONNREFUSED 127.0.0.1:443'),
    said('Request timed out'),
    said('initialize timeout after 30s'),
    said('spawn /usr/local/bin/agent ENOENT'),
    said('OAuth token has expired'),
    said('You have hit your usage limit'),
    said('Too many requests'),
    said('Failed', null, { status: 503 }),
    said(`Session not found: ${ID} (network error)`, -32002),
  ])('keeps the session after a temporary error: %s', (error) => {
    for (const agent of ['claude-code', 'codex', 'opencode', 'pi', 'gemini'] as const) {
      expect(resumeFailure(agent, ID, error)).toBe('temporary')
    }
  })

  it('takes a Codex session another process holds as temporary', () => {
    expect(resumeFailure('codex', ID, said(t('codex.heldElsewhere'), -32600))).toBe('temporary')
  })

  it.each<[AgentId, unknown]>([
    ['claude-code', said('Query closed before response received', -32002)],
    ['claude-code', said('Claude Code process exited with code 1')],
    ['codex', said(`thread not loaded: ${ID}`, -32002)],
    ['opencode', said('Not found', null, { status: 404 })],
    ['pi', said('Pi exited before replying', null, { piResumeExited: true })],
    ['gemini', said('Resource not found', -32002)],
    ['gemini', said('Resource not found: /work/app/AGENTS.md', -32002)],
    ['gemini', said('session model not found')],
    ['gemini', said('No session token')],
    ['gemini', said('No such project', -32603)],
    ['gemini', new Error('Something broke')],
  ])('%s leaves it open: %s', (agent, error) => {
    expect(resumeFailure(agent, ID, error)).toBe('unclear')
  })
})
