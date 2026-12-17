import { describe, expect, it } from 'vitest'
import { hasQuotaOrRateLimitJsonError, matchesQuotaOrRateLimitErrorData } from './errors'

describe('quota and rate-limit JSON error classification (#6675)', () => {
  it('detects HTTP 403 gateway quota_exceeded and rate_limit JSON payloads', () => {
    expect(
      hasQuotaOrRateLimitJsonError(
        'API Error: 403 https://gateway.example.com: {"error":{"code":"group_daily_quota_exceeded","type":"quota_exceeded"}} (HTTP 403)',
      ),
    ).toBe(true)
    expect(
      hasQuotaOrRateLimitJsonError(
        'API Error: 403 {"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}',
      ),
    ).toBe(true)
    expect(
      hasQuotaOrRateLimitJsonError(
        'HTTP 403: {"code":"daily_quota_limit","type":"forbidden","message":"Daily limit reached"}',
      ),
    ).toBe(true)
    expect(
      hasQuotaOrRateLimitJsonError(
        'API Error: 403 {"error":{"type":"insufficient_quota","code":"quota_exhausted"}}',
      ),
    ).toBe(true)
    // Truncated and escaped JSON error payloads still match structured type/code fields.
    expect(
      hasQuotaOrRateLimitJsonError(
        'API Error: 403 gw: {"error":{"code":"group_daily_quota_exceeded","type":"quota_exce',
      ),
    ).toBe(true)
    expect(
      hasQuotaOrRateLimitJsonError(
        'Upstream error: {\\"error\\":{\\"code\\":\\"rate_limit_exceeded\\",\\"type\\":\\"rate_limit\\"}}',
      ),
    ).toBe(true)
  })

  it('does not misclassify genuine authentication or permission errors as quota errors', () => {
    expect(hasQuotaOrRateLimitJsonError('Failed to authenticate. API Error: 401')).toBe(false)
    expect(
      hasQuotaOrRateLimitJsonError(
        'API Error: 403 {"error":{"type":"authentication_error","code":"invalid_api_key","message":"Invalid API key"}}',
      ),
    ).toBe(false)
    expect(
      hasQuotaOrRateLimitJsonError(
        'API Error: 403 {"error":{"type":"permission_error","code":"forbidden","message":"Check your rate_limit or sign in"}}',
      ),
    ).toBe(false)
    expect(hasQuotaOrRateLimitJsonError('Please run /login')).toBe(false)
  })

  it('matches structured error data objects on top-level or nested error fields', () => {
    expect(matchesQuotaOrRateLimitErrorData({ type: 'quota_exceeded' })).toBe(true)
    expect(
      matchesQuotaOrRateLimitErrorData({ error: { code: 'group_daily_quota_exceeded' } }),
    ).toBe(true)
    expect(matchesQuotaOrRateLimitErrorData({ error: { type: 'rate_limit_error' } })).toBe(true)
    expect(matchesQuotaOrRateLimitErrorData({ error: { type: 'authentication_error' } })).toBe(
      false,
    )
    expect(matchesQuotaOrRateLimitErrorData(null)).toBe(false)
    expect(matchesQuotaOrRateLimitErrorData(['quota_exceeded'])).toBe(false)
  })
})
