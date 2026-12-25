import { describe, expect, it } from 'vitest'
import { formatPortErrorMessage, PortRequestError, toPortRequestError } from './port-rpc'

describe('toPortRequestError', () => {
  it('rehydrates plain preload PortRejection objects into PortRequestError instances', () => {
    const plain = {
      name: 'PortRequestError',
      code: 'invalid_params',
      message: 'host is not a valid SSH host',
      data: { field: 'host' },
    }
    const err = toPortRequestError(plain)
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(PortRequestError)
    expect((err as PortRequestError).code).toBe('invalid_params')
    expect((err as PortRequestError).message).toBe('host is not a valid SSH host')
    expect((err as PortRequestError).data).toEqual({ field: 'host' })
    expect(String(err)).not.toContain('[object Object]')
  })

  it('preserves existing Error instances and non-PortError values unchanged', () => {
    const native = new Error('boom')
    expect(toPortRequestError(native)).toBe(native)
    const portErr = new PortRequestError({ code: 'timeout', message: 'Timed out' })
    expect(toPortRequestError(portErr)).toBe(portErr)
    expect(toPortRequestError('plain string')).toBe('plain string')
  })
})

describe('formatPortErrorMessage', () => {
  it('extracts readable messages from plain objects without ever producing [object Object]', () => {
    expect(
      formatPortErrorMessage({
        name: 'PortRequestError',
        code: 'invalid_params',
        message: 'host is not a valid SSH host',
      }),
    ).toBe('host is not a valid SSH host')
    expect(formatPortErrorMessage({ code: 'timeout', message: '' })).toBe('timeout')
    expect(formatPortErrorMessage({ reason: 'Socket closed' })).toBe('Socket closed')
    expect(formatPortErrorMessage({ error: { message: 'Nested failure' } })).toBe('Nested failure')
    expect(formatPortErrorMessage({})).toBe('Unknown error')
  })
})
