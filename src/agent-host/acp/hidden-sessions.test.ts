import { describe, expect, it } from 'vitest'
import { hiddenRemoval, promptsHidden, removesHiddenSessionsForVersion } from './hidden-sessions'

const both = { closeSession: true, deleteSession: true }

describe('hidden session removal', () => {
  it("deletes Junie's hidden sessions only on the build that was checked", () => {
    expect(hiddenRemoval('junie', both, '26.10.27 (3893.5)')).toBe('delete')
    expect(hiddenRemoval('junie', both, '26.11.13 (4020.10)')).toBeNull()
    expect(hiddenRemoval('junie', both, null)).toBeNull()
    expect(
      hiddenRemoval('junie', { ...both, deleteSession: false }, '26.10.27 (3893.5)'),
    ).toBeNull()
  })

  it('opens none for an agent whose removal was not checked', () => {
    expect(hiddenRemoval('gemini', both, '0.40.0')).toBeNull()
  })

  it('uses close-unprompted on agy 1.5.9–1.5.18 and upgrades to close-and-clean from 1.5.19 on', () => {
    expect(hiddenRemoval('antigravity', both, '1.5.9')).toBe('close-unprompted')
    expect(hiddenRemoval('antigravity', both, '1.5.18')).toBe('close-unprompted')
    expect(hiddenRemoval('antigravity', both, '1.5.19')).toBe('close-and-clean')
    expect(hiddenRemoval('antigravity', both, '1.5.25')).toBe('close-and-clean')
    expect(hiddenRemoval('antigravity', both, '1.6.0')).toBe('close-and-clean')
    expect(hiddenRemoval('antigravity', both, '1.4.3')).toBeNull()
    expect(hiddenRemoval('antigravity', both, null)).toBeNull()
    expect(hiddenRemoval('antigravity', { ...both, closeSession: false }, '1.5.9')).toBeNull()
    expect(hiddenRemoval('antigravity', { ...both, closeSession: false }, '1.5.19')).toBeNull()
    expect(promptsHidden('close-unprompted')).toBe(false)
    expect(promptsHidden('close-and-clean')).toBe(true)
    expect(promptsHidden('delete')).toBe(true)
    expect(promptsHidden(null)).toBe(false)
  })

  it('按已知版本提前判断隐藏会话无痕清理能力，未知版本交由运行时确认', () => {
    // Antigravity 在 1.5.19 之前不支持无痕清理，已知旧版本应提前排除。
    expect(removesHiddenSessionsForVersion('antigravity', '1.5.18')).toBe(false)
    expect(removesHiddenSessionsForVersion('antigravity', '1.4.3')).toBe(false)
    expect(removesHiddenSessionsForVersion('antigravity', '1.5.19')).toBe(true)
    expect(removesHiddenSessionsForVersion('antigravity', null)).toBe(true)
    // Junie 仅核验版本允许，已知其他版本提前排除。
    expect(removesHiddenSessionsForVersion('junie', '26.10.27 (3893.5)')).toBe(true)
    expect(removesHiddenSessionsForVersion('junie', '26.11.13 (4020.10)')).toBe(false)
    expect(removesHiddenSessionsForVersion('junie', null)).toBe(true)
    // 未验证或无删除能力的 harness 无论版本均返回 false。
    expect(removesHiddenSessionsForVersion('gemini', null)).toBe(false)
    expect(removesHiddenSessionsForVersion('gemini', '0.40.0')).toBe(false)
    expect(removesHiddenSessionsForVersion('opencode', '2.3.2')).toBe(true)
  })
})
