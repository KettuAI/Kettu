import type { AgentDefinition } from '../catalog'

export const MINION: AgentDefinition = {
  id: 'minion',
  protocol: 'acp-providers',
  limitsReason: 'model-provider-managed',
  name: 'Minion Code',
  registryId: 'minion-code',
  // The registry lists 0.1.44, which imports AuthMethod, gone from agent-client-protocol 0.9.0.
  // 0.1.45 declares `agent-client-protocol>=0.12.1` with no upper bound and imports `text_block`,
  // which was removed in agent-client-protocol 1.x.
  launch: {
    kind: 'uvx',
    package: 'minion-code',
    args: ['acp'],
    minimum: '0.1.45',
    with: ['agent-client-protocol<1'],
  },
  install: { hint: 'detect.hint.uv', url: 'https://docs.astral.sh/uv/' },
}
