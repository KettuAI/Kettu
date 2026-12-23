import { describe, expect, it } from 'vitest'
import { AgentRequestError } from './connection'
import { modelRefusal, RefusedLightModels } from './light-refusals'

const failed = (message: string, data?: unknown): AgentRequestError =>
  new AgentRequestError('agent_error', message, null, data)

describe('modelRefusal', () => {
  it.each([
    [
      'Pi',
      failed(
        'OpenAI API error (400): {"type":"invalid_request_error","code":"model_not_found","message":"The \'gpt-4.1-mini\' model is not supported when using Codex with a ChatGPT account.","subreason":"model_not_in_accessible_catalog"}',
      ),
      'model_not_found',
    ],
    [
      'Codex',
      failed(
        '{"detail":"The \'gpt-6.3-astra\' model is not supported when using Codex with a ChatGPT account."}',
        { codexErrorInfo: 'badRequest', message: 'unexpected status 400' },
      ),
      'not supported by the account',
    ],
    [
      'Claude Code',
      failed(
        "There's an issue with the selected model (claude-haiku-4-5). It may not exist or you may not have access to it.",
      ),
      'not available to the account',
    ],
    [
      'a structured code',
      failed('Bad request', { error: { code: 'model_not_found' } }),
      'model_not_found',
    ],
  ])('reads the refusal of %s', (_name, error, reason) => {
    expect(modelRefusal(error)).toBe(reason)
  })

  it.each([
    ['quota', failed('429 {"error":{"code":"insufficient_quota"}}', { status: 429 })],
    ['credit', failed('Insufficient balance', { status: 402 })],
    ['network', failed('fetch failed: ECONNRESET')],
    ['a refused key', failed('401 {"error":{"code":"invalid_api_key"}}', { status: 401 })],
    ['sign-in', new AgentRequestError('auth_required', 'The model needs a sign-in')],
    ['a stopped agent', new AgentRequestError('closed', 'Pi stopped')],
    ['a request the model does not take', failed('400 this model does not support images')],
    ['something else not found', failed('404 {"code":"session_not_found"}', { status: 404 })],
    ['a plain error', new Error('model_not_found')],
  ])('takes no refusal from %s', (_name, error) => {
    expect(modelRefusal(error)).toBeNull()
  })
})

describe('RefusedLightModels', () => {
  it('keeps agents and accounts apart', () => {
    const refused = new RefusedLightModels()
    refused.of('codex', 'account a').add('gpt-mini')
    expect(refused.of('codex', 'account a').has('gpt-mini')).toBe(true)
    expect(refused.of('codex', 'account b').has('gpt-mini')).toBe(false)
    expect(refused.of('codex~two', 'account a').has('gpt-mini')).toBe(false)
  })

  it('forgets an agent, also for a request that was on its way', () => {
    const refused = new RefusedLightModels()
    const before = refused.of('codex', 'a')
    refused.of('pi', 'a').add('x-mini')
    refused.clear('codex')
    before.add('gpt-mini')
    expect(refused.of('codex', 'a').size).toBe(0)
    expect(refused.of('pi', 'a').has('x-mini')).toBe(true)
  })
})
