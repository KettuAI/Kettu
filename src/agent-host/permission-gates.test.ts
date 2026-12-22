import { describe, expect, it } from 'vitest'
import { gateFor, gatePasses, type GateAction } from './permission-gates'

const STOPS_IN_AUTO: GateAction[] = [
  'marketplace.publish.public',
  'marketplace.delete',
  'browser.upload',
  'repo.config',
  'ssh.access.production',
  'ssh.exec.risky',
  'device.erase',
]

const PASSES_IN_AUTO: GateAction[] = [
  'settings.change',
  'extension.install',
  'mcp.add',
  'mcp.switch',
  'marketplace.unlist',
  'marketplace.publish',
  'workflow.approve',
  'routine.change',
  'bot.change',
  'project.register',
  'memory.global',
  'device.physical',
  'ssh.access',
  'ssh.exec',
]

const ASKS_WHEN_UNATTENDED: GateAction[] = [
  'settings.change',
  'extension.install',
  'mcp.add',
  'mcp.switch',
  'routine.change',
  'bot.change',
  'memory.global',
]

const ALL = [...STOPS_IN_AUTO, ...PASSES_IN_AUTO]

describe('gateFor', () => {
  it.each(ALL)('passes %s in Full access', (action) => {
    expect(gateFor('full', action)).toBe('allow')
    expect(gatePasses('full', action)).toBe(true)
  })

  it.each(STOPS_IN_AUTO)('stops %s for a card in Auto', (action) => {
    expect(gateFor('auto', action)).toBe('ask')
    expect(gatePasses('auto', action)).toBe(false)
  })

  it.each(PASSES_IN_AUTO)('applies %s directly in Auto', (action) => {
    expect(gateFor('auto', action)).toBe('allow')
  })

  it.each(PASSES_IN_AUTO)('decides %s in an unattended Auto turn', (action) => {
    const asks = ASKS_WHEN_UNATTENDED.includes(action)
    expect(gateFor('auto', action, false)).toBe(asks ? 'ask' : 'allow')
    expect(gateFor('full', action, false)).toBe('allow')
    expect(gateFor('ask', action, false)).toBe('default')
  })

  it.each(ALL)('keeps each gate rule for %s in Ask', (action) => {
    expect(gateFor('ask', action)).toBe('default')
    expect(gatePasses('ask', action)).toBe(false)
  })
})
