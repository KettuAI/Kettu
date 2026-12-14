import { describe, expect, it } from 'vitest'
import {
  applyBranchTemplatePrefix,
  branchTemplateProblem,
  splitBranchTemplatePrefix,
} from './branch-name'

describe('splitBranchTemplatePrefix', () => {
  it('splits the default kettu/{slug} template', () => {
    expect(splitBranchTemplatePrefix('kettu/{slug}')).toEqual({
      editable: true,
      prefix: 'kettu',
      dynamicPrefix: false,
      rest: '{slug}',
      literalBeforeSlug: '',
    })
    expect(splitBranchTemplatePrefix('')).toEqual({
      editable: true,
      prefix: 'kettu',
      dynamicPrefix: false,
      rest: '{slug}',
      literalBeforeSlug: '',
    })
  })

  it('handles templates with no prefix or nested prefixes', () => {
    expect(splitBranchTemplatePrefix('{slug}')).toEqual({
      editable: true,
      prefix: '',
      dynamicPrefix: false,
      rest: '{slug}',
      literalBeforeSlug: '',
    })
    expect(splitBranchTemplatePrefix('team/feat/{slug}')).toEqual({
      editable: true,
      prefix: 'team/feat',
      dynamicPrefix: false,
      rest: '{slug}',
      literalBeforeSlug: '',
    })
  })

  it('preserves placeholders and literals after the slash', () => {
    expect(splitBranchTemplatePrefix('{type}/{issue}-{slug}')).toEqual({
      editable: true,
      prefix: 'feat',
      dynamicPrefix: true,
      rest: '{issue}-{slug}',
      literalBeforeSlug: '',
    })
    expect(splitBranchTemplatePrefix('kettu/pre-{slug}-v2')).toEqual({
      editable: true,
      prefix: 'kettu',
      dynamicPrefix: false,
      rest: 'pre-{slug}-v2',
      literalBeforeSlug: 'pre-',
    })
    expect(splitBranchTemplatePrefix('kettu-{slug}')).toEqual({
      editable: true,
      prefix: '',
      dynamicPrefix: false,
      rest: 'kettu-{slug}',
      literalBeforeSlug: 'kettu-',
    })
  })

  it('marks templates without {slug} as non-editable', () => {
    expect(splitBranchTemplatePrefix('release/main')).toEqual({
      editable: false,
      prefix: '',
      dynamicPrefix: false,
      rest: 'release/main',
      literalBeforeSlug: '',
    })
  })
})

describe('applyBranchTemplatePrefix', () => {
  it('replaces or clears the prefix while preserving the rest', () => {
    expect(applyBranchTemplatePrefix('kettu/{slug}', 'feat')).toBe('feat/{slug}')
    expect(applyBranchTemplatePrefix('kettu/{slug}', '')).toBe('{slug}')
    expect(applyBranchTemplatePrefix('{slug}', 'dev')).toBe('dev/{slug}')
    expect(applyBranchTemplatePrefix('team/feat/{slug}', 'fix')).toBe('fix/{slug}')
    expect(applyBranchTemplatePrefix('{type}/{issue}-{slug}', 'fix')).toBe('fix/{issue}-{slug}')
    expect(applyBranchTemplatePrefix('{type}/{issue}-{slug}', '')).toBe('{issue}-{slug}')
    expect(applyBranchTemplatePrefix('kettu/{slug}-dev', 'feat')).toBe('feat/{slug}-dev')
    expect(applyBranchTemplatePrefix('kettu-{slug}', 'feat')).toBe('feat/kettu-{slug}')
    expect(applyBranchTemplatePrefix('release/main', 'feat')).toBe('release/main')
  })
})

describe('branchTemplateProblem', () => {
  it('accepts valid templates with or without prefix', () => {
    expect(branchTemplateProblem('kettu/{slug}')).toBeNull()
    expect(branchTemplateProblem('{slug}')).toBeNull()
    expect(branchTemplateProblem('team/feat/{slug}')).toBeNull()
    expect(branchTemplateProblem('{type}/{issue}-{slug}')).toBeNull()
  })

  it('rejects git-invalid prefixes, unknown placeholders, and excessive lengths', () => {
    expect(branchTemplateProblem('-bad/{slug}')).toBe('dash')
    expect(branchTemplateProblem('/bad/{slug}')).toBe('emptyComponent')
    expect(branchTemplateProblem('bad//{slug}')).toBe('emptyComponent')
    expect(branchTemplateProblem('bad..name/{slug}')).toBe('dots')
    expect(branchTemplateProblem('bad name/{slug}')).toBe('special')
    expect(branchTemplateProblem('.hidden/{slug}')).toBe('componentDot')
    expect(branchTemplateProblem('name.lock/{slug}')).toBe('componentLock')
    expect(branchTemplateProblem('{user}/{slug}')).toBe('placeholder')
    expect(branchTemplateProblem(`${'a'.repeat(201)}/{slug}`)).toBe('tooLong')
  })
})
