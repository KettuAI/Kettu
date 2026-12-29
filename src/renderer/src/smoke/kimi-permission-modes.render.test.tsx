// Regression tests for #13529: Kimi Code permission mode classification, alert styling, and
// Shift+Tab cycling must treat Kimi `auto` (Never Ask) as Full access and `yolo` (Ask When Needed)
// as routine auto, without changing non-Kimi harnesses.

import { act, cleanup, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { SelectOption } from '@renderer/features/session/composer/levels'
import {
  useModeControl,
  type ModeControlProps,
} from '@renderer/features/session/composer/mode-control'
import { modeLook, nextMode } from '@renderer/features/session/composer/modes'

afterEach(() => {
  cleanup()
})

const KIMI_OPTION: SelectOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'default',
  choices: [
    { value: 'default', name: 'Default' },
    { value: 'plan', name: 'Plan' },
    { value: 'yolo', name: 'YOLO' },
    { value: 'auto', name: 'Auto' },
  ],
}

const ZCODE_OPTION: SelectOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'default',
  choices: [
    { value: 'default', name: 'Default' },
    { value: 'auto', name: 'Auto' },
    { value: 'yolo', name: 'YOLO' },
  ],
}

function captureModeControl(
  option: SelectOption,
  agentId: AgentId,
): {
  current: () => ModeControlProps
  picked: string[]
} {
  let latest: ModeControlProps | null = null
  const picked: string[] = []

  function Probe() {
    const [value, setValue] = useState(String(option.value))
    const onSelect = vi.fn(async (_id: string, next: string | boolean) => {
      if (typeof next === 'string') {
        picked.push(next)
        setValue(next)
      }
      return true
    })
    latest = useModeControl({ ...option, value }, onSelect, { agentId })
    return null
  }

  render(<Probe />)
  return { current: () => latest!, picked }
}

describe('Kimi Code permission mode look and Shift+Tab cycling (#13529)', () => {
  it('classifies Kimi auto as full and Kimi yolo as auto without inverting other harnesses', () => {
    expect(modeLook('default', 'kimi')).toBe('asks')
    expect(modeLook('plan', 'kimi')).toBe('plan')
    expect(modeLook('yolo', 'kimi')).toBe('auto')
    expect(modeLook('auto', 'kimi')).toBe('full')

    expect(modeLook('yolo', 'zcode')).toBe('full')
    expect(modeLook('auto', 'zcode')).toBe('auto')
    expect(modeLook('auto', 'claude-code')).toBe('auto')
    expect(modeLook('bypassPermissions', 'claude-code')).toBe('full')
  })

  it('skips Kimi auto during Shift+Tab cycling while cycling through Kimi yolo', () => {
    const kimiChoices = KIMI_OPTION.choices
    expect(nextMode(kimiChoices, 'default', 'kimi')).toBe('plan')
    expect(nextMode(kimiChoices, 'plan', 'kimi')).toBe('yolo')
    expect(nextMode(kimiChoices, 'yolo', 'kimi')).toBe('default')
    // Leaving Full access (`auto`) still cycles out cleanly to the next non-full mode.
    expect(nextMode(kimiChoices, 'auto', 'kimi')).toBe('default')

    // Non-Kimi harnesses continue skipping `yolo` and cycling through `auto`.
    const zcodeChoices = ZCODE_OPTION.choices
    expect(nextMode(zcodeChoices, 'default', 'zcode')).toBe('auto')
    expect(nextMode(zcodeChoices, 'auto', 'zcode')).toBe('default')
  })

  it('marks Kimi auto with alert tone and excludes it from useModeControl Shift+Tab', async () => {
    const kimi = captureModeControl(KIMI_OPTION, 'kimi')
    const byId = new Map(kimi.current().approvalModes?.map((m) => [m.id, m]))
    expect(byId.get('auto')?.tone).toBe('alert')
    expect(byId.get('yolo')?.tone).toBeUndefined()
    expect(byId.get('default')?.tone).toBeUndefined()

    // Pressing Shift+Tab three times cycles default -> plan -> yolo -> default, never entering auto.
    await act(async () => {
      kimi.current().onApprovalCycle?.()
    })
    await act(async () => {
      kimi.current().onApprovalCycle?.()
    })
    await act(async () => {
      kimi.current().onApprovalCycle?.()
    })
    expect(kimi.picked).toEqual(['plan', 'yolo', 'default'])

    // ZCode keeps alert tone on `yolo` and normal tone on `auto`.
    const zcode = captureModeControl(ZCODE_OPTION, 'zcode')
    const zcodeById = new Map(zcode.current().approvalModes?.map((m) => [m.id, m]))
    expect(zcodeById.get('yolo')?.tone).toBe('alert')
    expect(zcodeById.get('auto')?.tone).toBeUndefined()
  })
})
