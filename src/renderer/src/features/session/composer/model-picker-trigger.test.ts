import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { HARNESS_IDS, SINGLE_VENDOR_HARNESSES, isMultiVendorAgent } from '@shared/agents'
import { ModelPicker, type PickerModel } from '@renderer/components/affect/model-picker'

const MODELS: PickerModel[] = [
  {
    id: 'openai/gpt-5.4',
    name: 'GPT-5.4',
    description: 'openai',
    icon: createElement('span', { 'data-vendor-mark': 'codex' }),
  },
  {
    id: 'anthropic/claude-opus-4-6',
    name: 'Claude Opus 4.6',
    description: 'anthropic',
    icon: createElement('span', { 'data-vendor-mark': 'claude-code' }),
  },
]

const EFFORTS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
]

function extractTriggerMarkup(html: string): string {
  const match = html.match(/<button[^>]*class="ui-mdpc__trigger"[^>]*>[\s\S]*?<\/button>/)
  expect(match).not.toBeNull()
  return match![0]
}

function extractListMarkup(html: string): string {
  const match = html.match(
    /<div[^>]*class="ui-mdpc__list"[^>]*>[\s\S]*?<\/div><\/div><div class="ui-mdpc__foot"/,
  )
  expect(match).not.toBeNull()
  return match![0]
}

describe('ModelPicker trigger glyph hiding', () => {
  it('omits the vendor glyph on the trigger when hideTriggerGlyph is true while keeping model name, effort, lead, and menu icons', () => {
    const html = renderToStaticMarkup(
      createElement(ModelPicker, {
        className: 'kettu-model-picker',
        models: MODELS,
        value: 'openai/gpt-5.4',
        efforts: EFFORTS,
        effort: 'high',
        hideTriggerGlyph: true,
        triggerLead: createElement('span', { className: 'kettu-model-warn' }),
        toggles: [],
      }),
    )

    const trigger = extractTriggerMarkup(html)
    expect(trigger).not.toContain('ui-mdpc__glyph')
    expect(trigger).not.toContain('data-vendor-mark="codex"')
    expect(trigger).toContain('kettu-model-warn')
    expect(trigger).toContain('GPT-5.4')
    expect(trigger).toContain('High')
    expect(trigger).toContain('ui-mdpc__chevron')

    const list = extractListMarkup(html)
    expect(list).toContain('ui-mdpc__glyph')
    expect(list).toContain('data-vendor-mark="codex"')
    expect(list).toContain('data-vendor-mark="claude-code"')
  })

  it('keeps the vendor glyph on the trigger by default for single-vendor agents', () => {
    const html = renderToStaticMarkup(
      createElement(ModelPicker, {
        className: 'kettu-model-picker',
        models: MODELS,
        value: 'openai/gpt-5.4',
        efforts: EFFORTS,
        effort: 'high',
        toggles: [],
      }),
    )

    const trigger = extractTriggerMarkup(html)
    expect(trigger).toContain('ui-mdpc__glyph')
    expect(trigger).toContain('data-vendor-mark="codex"')
    expect(trigger).toContain('GPT-5.4')
    expect(trigger).toContain('High')
    expect(trigger).toContain('ui-mdpc__chevron')
  })

  it('classifies single-vendor harnesses and added accounts consistently', () => {
    for (const harness of SINGLE_VENDOR_HARNESSES) {
      expect(HARNESS_IDS).toContain(harness)
      expect(isMultiVendorAgent(harness)).toBe(false)
    }

    expect(isMultiVendorAgent('claude-code~work')).toBe(false)
    expect(isMultiVendorAgent('codex~work')).toBe(false)
    expect(isMultiVendorAgent('antigravity~work')).toBe(false)

    expect(isMultiVendorAgent('pi')).toBe(true)
    expect(isMultiVendorAgent('opencode')).toBe(true)
    expect(isMultiVendorAgent('omp')).toBe(true)
    expect(isMultiVendorAgent('cline')).toBe(true)
    expect(isMultiVendorAgent('copilot')).toBe(true)
    expect(isMultiVendorAgent('cursor')).toBe(true)
    expect(isMultiVendorAgent('codebuddy~work')).toBe(true)
  })
})
