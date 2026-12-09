import { describe, expect, it } from 'vitest'
import {
  AGY_FORK_MIN_VERSION,
  METHOD_NOT_FOUND_CODE,
  acpDeclaresForkAtMessage,
  agyVersionSupportsFork,
  isAgyForkUnsupportedError,
} from './agy-fork'

describe('Antigravity fork 版本与能力探测', () => {
  it('按最低版本 1.5.23 判定 CLI 是否支持原生 session/fork', () => {
    expect(AGY_FORK_MIN_VERSION).toBe('1.5.23')
    expect(agyVersionSupportsFork(null)).toBe(false)
    expect(agyVersionSupportsFork(undefined)).toBe(false)
    expect(agyVersionSupportsFork('')).toBe(false)
    expect(agyVersionSupportsFork('dev')).toBe(false)
    expect(agyVersionSupportsFork('1.5.9')).toBe(false)
    expect(agyVersionSupportsFork('1.5.22')).toBe(false)
    expect(agyVersionSupportsFork('1.5.23')).toBe(true)
    expect(agyVersionSupportsFork('v1.5.23')).toBe(true)
    expect(agyVersionSupportsFork('1.5.26')).toBe(true)
    expect(agyVersionSupportsFork('2.0.0')).toBe(true)
  })

  it('严格区分标准整会话 fork: {} 与显式声明的原生历史消息点分叉能力', () => {
    expect(acpDeclaresForkAtMessage(undefined)).toBe(false)
    expect(acpDeclaresForkAtMessage(null)).toBe(false)
    expect(acpDeclaresForkAtMessage({})).toBe(false)
    expect(acpDeclaresForkAtMessage({}, { antigravity: { tier: true, autoReview: true } })).toBe(
      false,
    )
    expect(acpDeclaresForkAtMessage({ atMessage: true })).toBe(true)
    expect(acpDeclaresForkAtMessage({ forkAtMessage: true })).toBe(true)
    expect(acpDeclaresForkAtMessage({ cursors: true })).toBe(true)
    expect(acpDeclaresForkAtMessage({ cursor: true })).toBe(true)
    expect(acpDeclaresForkAtMessage({ messagePoint: true })).toBe(true)
    expect(acpDeclaresForkAtMessage({ _meta: { atMessage: true } })).toBe(true)
    expect(acpDeclaresForkAtMessage({ _meta: { antigravity: { forkAtMessage: true } } })).toBe(true)
    expect(acpDeclaresForkAtMessage({}, { antigravity: { forkAtMessage: true } })).toBe(true)
    expect(acpDeclaresForkAtMessage({}, { antigravity: { fork: { atMessage: true } } })).toBe(true)
    expect(acpDeclaresForkAtMessage({}, { antigravity: { fork: { cursors: true } } })).toBe(true)
  })

  it('仅将 -32601 或方法未找到文案判定为上游不支持 session/fork', () => {
    expect(isAgyForkUnsupportedError({ rpcCode: METHOD_NOT_FOUND_CODE })).toBe(true)
    expect(isAgyForkUnsupportedError({ code: METHOD_NOT_FOUND_CODE })).toBe(true)
    expect(isAgyForkUnsupportedError(new Error('Method not found: session/fork'))).toBe(true)
    expect(isAgyForkUnsupportedError(new Error('session/fork is not supported by this CLI'))).toBe(
      true,
    )
    expect(isAgyForkUnsupportedError({ rpcCode: -32002, message: 'Session not found' })).toBe(false)
    expect(isAgyForkUnsupportedError(new Error('Network timeout'))).toBe(false)
    expect(isAgyForkUnsupportedError(null)).toBe(false)
  })
})
