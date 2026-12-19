// A session on a model API must not run on a model its launch did not name: the prompt would go
// to the vendor of whatever model the harness fell back to.

import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { AcpConnection, inProcessTransport } from './connection'

const WANTED = 'kettu-1a2b3c/model-v1'

function modelOption(current: string) {
  return {
    type: 'select' as const,
    id: 'model',
    name: 'Model',
    category: 'model' as const,
    currentValue: current,
    options: [
      { value: 'auto', name: 'Auto' },
      { value: WANTED, name: 'model-v1' },
    ],
  }
}

function connect(switchTo: (value: string) => string | null) {
  const app = agent({ name: 'harness' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'harness', title: 'Harness', version: '1.0.0' },
      agentCapabilities: {},
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({
      sessionId: 's1',
      configOptions: [modelOption('auto')],
    }))
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      const next = switchTo(String(ctx.params.value))
      if (next === null) throw new Error('Invalid or unavailable model')
      return { configOptions: [modelOption(next)] }
    })
  return AcpConnection.connect(inProcessTransport(app), {
    agentId: 'qoder',
    name: 'Qoder',
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  })
}

async function open(switchTo: (value: string) => string | null) {
  const connection = connect(switchTo)
  try {
    await connection.initialize('0.1.82')
    const setup = await connection.newSession('/work', {
      providerLaunch: { env: {}, acpModel: WANTED },
    })
    return setup.config.find((option) => option.id === 'model')?.value
  } finally {
    connection.close()
  }
}

describe('a launch that names its ACP model', () => {
  it('starts the session on that model', async () => {
    await expect(open((value) => value)).resolves.toBe(WANTED)
  })

  it('fails the session when the harness refuses the model, rather than keep its own', async () => {
    await expect(open(() => null)).rejects.toThrow(/did not take the model kettu-1a2b3c\/model-v1/)
  })

  it('fails the session when the harness says yes and stays on another model', async () => {
    await expect(open(() => 'auto')).rejects.toThrow(/did not take the model/)
  })
})
