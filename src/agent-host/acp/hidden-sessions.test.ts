// Tests for ACP hidden-session removal policies, including Devin's unprompted delete-based probe.

import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { harnessOf } from '@shared/agents'
import { AcpConnection, inProcessTransport } from './connection'
import {
  hiddenRemoval,
  promptsHidden,
  removesHiddenSessions,
  removesHiddenSessionsForVersion,
} from './hidden-sessions'

describe('Devin unprompted hidden-session probing (#6684)', () => {
  it('enables delete-unprompted removal only when deleteSession is advertised while keeping prompted hidden sessions off', () => {
    expect(promptsHidden('delete-unprompted')).toBe(false)
    expect(removesHiddenSessions('devin')).toBe(false)
    expect(removesHiddenSessionsForVersion('devin', '3000.17.21')).toBe(false)

    expect(hiddenRemoval('devin', { closeSession: true, deleteSession: true }, '3000.17.21')).toBe(
      'delete-unprompted',
    )
    expect(hiddenRemoval('devin~work', { closeSession: false, deleteSession: true }, null)).toBe(
      'delete-unprompted',
    )

    // Devin's session/close keeps rows in sessions.db, so close-only must never enable hidden probes.
    expect(
      hiddenRemoval('devin', { closeSession: true, deleteSession: false }, '3000.17.21'),
    ).toBeNull()
    expect(hiddenRemoval('devin', { closeSession: false, deleteSession: false }, null)).toBeNull()
  })

  it('probes Devin models via session/new, rejects prompting the hidden session, and cleans up via session/delete', async () => {
    const deletedSessions: string[] = []
    const closedSessions: string[] = []
    let seq = 0

    const app = agent({ name: 'affogato' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.17.21' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            list: {},
            delete: {},
            close: { _meta: { 'cognition.ai/force': true } },
          },
        },
        authMethods: [{ id: 'devin-browser', name: 'Log in with browser' }],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: `devin-probe-${++seq}`,
        configOptions: [
          {
            type: 'select' as const,
            id: 'mode',
            name: 'Session Mode',
            category: 'mode' as const,
            currentValue: 'accept-edits',
            options: [{ value: 'accept-edits', name: 'Code' }],
          },
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'swe-2-1-max',
            options: [
              { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
              { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.delete, (ctx) => {
        deletedSessions.push(ctx.params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      const init = await connection.initialize('0.1.82')
      expect(init.version).toBe('3000.17.21')
      expect(init.capabilities.deleteSession).toBe(true)
      expect(connection.unpromptedSessions).toBe(true)
      expect(connection.hiddenSessions).toBe(false)

      const hidden = await connection.newSession(
        'C:\\Users\\dev\\AppData\\Roaming\\Kettu\\reports',
        {
          hidden: 'options',
        },
      )
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
        { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
      ])
      await expect(
        connection.prompt(hidden.sessionId, [{ type: 'text', text: 'must fail' }]),
      ).rejects.toThrow(/never prompted/i)

      await connection.removeHidden(hidden.sessionId, () => {})
      expect(deletedSessions).toEqual([hidden.sessionId])
      expect(closedSessions).toEqual([])
    } finally {
      connection.close()
    }
  })

  it('keeps unpromptedSessions disabled when an older Devin CLI does not advertise sessionCapabilities.delete', async () => {
    const app = agent({ name: 'affogato' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.13.4' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, close: {} },
      },
      authMethods: [],
    }))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      expect(connection.unpromptedSessions).toBe(false)
      expect(connection.hiddenSessions).toBe(false)
    } finally {
      connection.close()
    }
  })
})

describe('an agent whose removal was not checked', () => {
  it('opens a session only to read it, and only where session/delete is offered', () => {
    for (const id of ['qoder', 'kimi', 'qoder~work'] as const) {
      expect(hiddenRemoval(id, { closeSession: true, deleteSession: true })).toBe(
        'delete-unprompted',
      )
      expect(hiddenRemoval(id, { closeSession: true, deleteSession: false })).toBeNull()
      expect(removesHiddenSessionsForVersion(harnessOf(id), '1.2.3')).toBe(false)
    }
    // One that was checked on some versions alone stays with those.
    expect(hiddenRemoval('junie', { closeSession: true, deleteSession: true }, '0.0.1')).toBeNull()
  })
})
