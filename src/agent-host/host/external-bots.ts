// The accounts at other services as the host runs them: what they reach the outside with, and the
// answers to the calls about external Bots.

import path from 'node:path'
import { WebSocket } from 'ws'
import type { AgentId } from '@shared/agents'
import type { ExternalBotContract, ExternalConnectState } from '@shared/external-bots'
import type { AgentManager } from '../agents'
import type { ExternalBots } from '../bots/external'
import { ExternalAccounts, type ExternalAccountsDeps } from '../external/accounts'
import { ExternalConnecting } from '../external/connecting'
import { MUSED_MANIFEST_ID } from '../external/muse/program'
import { ruleFor } from '../harness-manifest'
import { createPublicFetch } from '../marketplace/mcp-fetch'
import type { HostNetwork } from '../network'
import type { HostOptions } from './options'

const SOCKET_BYTES = 16 * 1024 * 1024

export interface HostExternalBotsDeps {
  options: Pick<
    HostOptions,
    'userDataPath' | 'platform' | 'appVersion' | 'baseEnv' | 'fakeExternal'
  >
  agents(): AgentManager
  bots(): ExternalBots
  network: HostNetwork
  secrets: ExternalAccountsDeps['secrets']
  /** The agents are gone from the list, and what sessions they had can only be read. */
  removed(agentId: AgentId): Promise<void>
  connecting(state: ExternalConnectState): void
  log: ExternalAccountsDeps['log']
}

export class HostExternalBots {
  readonly accounts: ExternalAccounts
  private readonly connecting: ExternalConnecting

  constructor(deps: HostExternalBotsDeps) {
    const { options, network, secrets, log } = deps
    const { agents, bots } = deps
    this.accounts = new ExternalAccounts({
      root: path.join(options.userDataPath, 'external'),
      platform: options.platform,
      arch: process.arch,
      agents: {
        addExternalAgent: (agentId, def) => agents().addExternalAgent(agentId, def),
        removePluginAgent: async (agentId) => {
          await agents().removePluginAgent(agentId)
          await deps.removed(agentId)
        },
        ensureReady: (agentId) => agents().ensureReady(agentId),
        sessionsChanged: (agentId) => agents().sessionsChanged(agentId),
        stop: (agentId) => agents().stop(agentId),
      },
      bots: {
        conversationOf: (agentId, sessionId) => bots().conversationOf(agentId, sessionId),
        started: (agentId, sessionId, id) => bots().started(agentId, sessionId, id),
        wake: (agentId, id) => bots().wake(agentId, id),
        receives: (agentId) => bots().receives(agentId),
        changed: (agentId) => bots().changed(agentId),
        heard: (agentId, sessionId, since) => bots().heard(agentId, sessionId, since),
        sentFor: (sessionId, text) => bots().sentFor(sessionId, text),
        onceOnly: (sessionId) => bots().onceOnly(sessionId),
      },
      fetch: network.fetch,
      fileFetch: createPublicFetch(network.route()),
      socket: async (url) => {
        const agent = await network.socketAgent(new URL(url))
        // eslint-disable-next-line kettu/one-way-out -- it goes through the agent made for it.
        const socket = new WebSocket(url, {
          followRedirects: false,
          handshakeTimeout: 15_000,
          maxPayload: SOCKET_BYTES,
          ...(agent ? { agent } : {}),
        })
        socket.once('close', () => agent?.destroy())
        return socket
      },
      env: () => options.baseEnv,
      secrets,
      codex: () =>
        agents().ids(true).includes('codex')
          ? agents().harnessProgram('codex')
          : Promise.resolve(null),
      musedRule: () => ruleFor(agents().manifest(), MUSED_MANIFEST_ID, options.appVersion),
      ...(options.fakeExternal ? { fake: options.fakeExternal } : {}),
      log,
    })
    this.connecting = new ExternalConnecting(
      this.accounts,
      {
        botOf: (agentId) => bots().botOf(agentId),
        accountOf: (botId) => bots().accountOf(botId),
        create: (account, request) => bots().create(account, request),
        renewed: (botId) => bots().renewed(botId),
      },
      deps.connecting,
      (message) => log('warn', message),
    )
  }

  readonly handlers = (
    bots: ExternalBots,
  ): {
    [M in keyof ExternalBotContract]: (
      params: ExternalBotContract[M]['params'],
    ) => ExternalBotContract[M]['result'] | Promise<ExternalBotContract[M]['result']>
  } => ({
    'bots.externalOptions': ({ provider }) => this.connecting.options(provider),
    'bots.externalConnect': (request) => this.connecting.start(request),
    'bots.externalConnectState': ({ connectId }) => this.connecting.state(connectId),
    'bots.externalConnectCancel': ({ connectId }) => this.connecting.cancel(connectId),
    'bots.externalConversations': ({ botId }) => bots.conversations(botId),
    'bots.externalOpen': ({ botId, conversation }) => bots.open(botId, conversation),
    'bots.externalUpdate': (changes) => bots.update(changes),
    'bots.externalRetry': ({ botId }) => bots.retry(botId),
  })

  close(): void {
    this.connecting.close()
  }
}
