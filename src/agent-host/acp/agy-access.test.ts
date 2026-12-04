import { afterEach, describe, expect, it } from 'vitest'
import zhHost from '@shared/locales/zh-CN/host.json'
import enHost from '@shared/locales/en/host.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import type { ConfigOption } from '@shared/thread'
import { setLocale } from '../i18n'
import { AUTO_MODE, FULL_ACCESS, withAgyModes } from './agy-access'

function modeConfig(choices: NonNullable<ConfigOption['choices']>): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices,
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-3-pro',
      choices: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
    },
  ]
}

const NATIVE_CHOICES: NonNullable<ConfigOption['choices']> = [
  {
    value: 'default',
    name: 'Default',
    description: 'Ask before edits and commands, per your permission settings.',
  },
  {
    value: 'accept-edits',
    name: 'Accept edits',
    description: 'Approve file edits in the workspace without asking.',
  },
  {
    value: AUTO_MODE,
    name: 'Auto',
    description: 'Approve edits and safe commands automatically.',
  },
  {
    value: 'plan',
    name: 'Plan',
    description: 'Plan carefully before executing a task.',
  },
]

describe('withAgyModes localization', () => {
  afterEach(() => {
    setLocale('en')
  })

  it('localizes all 5 Antigravity modes in zh-CN including native auto', () => {
    setLocale('zh-CN')
    const result = withAgyModes(modeConfig(NATIVE_CHOICES), { full: false, includeFull: true })
    const mode = result.find((option) => option.id === 'mode')!

    expect(mode.choices).toEqual([
      {
        value: 'default',
        name: zhHost.antigravity.mode.default.name,
        description: zhHost.antigravity.mode.default.description,
      },
      {
        value: 'accept-edits',
        name: zhHost.antigravity.mode.acceptEdits.name,
        description: zhHost.antigravity.mode.acceptEdits.description,
      },
      {
        value: AUTO_MODE,
        name: zhHost.antigravity.mode.auto.name,
        description: zhHost.antigravity.mode.auto.description,
      },
      {
        value: 'plan',
        name: zhHost.antigravity.mode.plan.name,
        description: zhHost.antigravity.mode.plan.description,
      },
      {
        value: FULL_ACCESS,
        name: zhHost.antigravity.mode.fullAccess.name,
        description: zhHost.antigravity.mode.fullAccess.description,
      },
    ])
    // Non-mode options stay untouched.
    expect(result.find((option) => option.id === 'model')?.choices).toEqual([
      { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
    ])
  })

  it('maps all 5 modes to host en translations including managed auto description', () => {
    setLocale('en')
    const result = withAgyModes(modeConfig(NATIVE_CHOICES), { full: false, includeFull: true })
    const mode = result.find((option) => option.id === 'mode')!

    expect(mode.choices).toEqual([
      {
        value: 'default',
        name: enHost.antigravity.mode.default.name,
        description: enHost.antigravity.mode.default.description,
      },
      {
        value: 'accept-edits',
        name: enHost.antigravity.mode.acceptEdits.name,
        description: enHost.antigravity.mode.acceptEdits.description,
      },
      {
        value: AUTO_MODE,
        name: enHost.antigravity.mode.auto.name,
        description: enHost.antigravity.mode.auto.description,
      },
      {
        value: 'plan',
        name: enHost.antigravity.mode.plan.name,
        description: enHost.antigravity.mode.plan.description,
      },
      {
        value: FULL_ACCESS,
        name: enHost.antigravity.mode.fullAccess.name,
        description: enHost.antigravity.mode.fullAccess.description,
      },
    ])
  })

  it('inserts localized auto before plan when agy omits auto and respects includeFull', () => {
    setLocale('zh-CN')
    const withoutAuto = NATIVE_CHOICES.filter((choice) => choice.value !== AUTO_MODE)
    const result = withAgyModes(modeConfig(withoutAuto), { full: false, includeFull: false })
    const mode = result.find((option) => option.id === 'mode')!

    expect(mode.choices).toEqual([
      {
        value: 'default',
        name: zhHost.antigravity.mode.default.name,
        description: zhHost.antigravity.mode.default.description,
      },
      {
        value: 'accept-edits',
        name: zhHost.antigravity.mode.acceptEdits.name,
        description: zhHost.antigravity.mode.acceptEdits.description,
      },
      {
        value: AUTO_MODE,
        name: zhHost.antigravity.mode.auto.name,
        description: zhHost.antigravity.mode.auto.description,
      },
      {
        value: 'plan',
        name: zhHost.antigravity.mode.plan.name,
        description: zhHost.antigravity.mode.plan.description,
      },
    ])
  })

  it('localizes mode value aliases, preserves extra fields, and leaves unknown modes unchanged', () => {
    setLocale('zh-CN')
    const result = withAgyModes(
      modeConfig([
        { value: 'acceptEdits', name: 'Accept edits', description: 'Raw', group: 'standard' },
        { value: 'full-access', name: 'Full access', description: 'Raw full' },
        { value: 'custom-mode', name: 'Custom mode', description: 'Agent-defined mode' },
        { value: 'toString', name: 'Prototype key', description: 'Must not crash' },
      ]),
      { full: false, includeFull: false },
    )
    const mode = result.find((option) => option.id === 'mode')!

    expect(mode.choices).toEqual([
      {
        value: 'acceptEdits',
        name: zhHost.antigravity.mode.acceptEdits.name,
        description: zhHost.antigravity.mode.acceptEdits.description,
        group: 'standard',
      },
      {
        value: 'full-access',
        name: zhHost.antigravity.mode.fullAccess.name,
        description: zhHost.antigravity.mode.fullAccess.description,
      },
      {
        value: 'custom-mode',
        name: 'Custom mode',
        description: 'Agent-defined mode',
      },
      {
        value: 'toString',
        name: 'Prototype key',
        description: 'Must not crash',
      },
      {
        value: AUTO_MODE,
        name: zhHost.antigravity.mode.auto.name,
        description: zhHost.antigravity.mode.auto.description,
      },
    ])
  })

  it('aligns zh-CN Antigravity follow start-mode label with the localized default mode name', () => {
    expect(zhSettings.agents.startMode.follow.antigravity).toBe(
      `跟随 Antigravity（${zhHost.antigravity.mode.default.name}）`,
    )
  })
})
