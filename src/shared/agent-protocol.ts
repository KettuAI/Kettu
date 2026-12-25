/** How Kettu talks to an agent; each protocol has its driver in `src/agent-host/drivers.ts`. */
export type AgentProtocol =
  | 'acp'
  | 'acp-folders'
  | 'acp-providers'
  | 'claude-sdk'
  | 'cline-sdk'
  | 'codex-app-server'
  | 'dsh-sdk'
  | 'external'
  | 'opencode-server'
  | 'pi-rpc'
  | 'zcode-cli'
