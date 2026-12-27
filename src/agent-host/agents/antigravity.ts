import { parseJsonVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'
import { AGY_CLI } from '../installed-cli'
import { AGY_MANIFEST_UPDATE, agyManifestUrls } from '../manifest-binary-update'

// The user's own Antigravity CLI in its ACP mode, checked on agy 1.5.9. It runs every command in
// the folder it started in, whatever folder a session names, so each session gets a process of its
// own started in its folder. Full access starts a session's process with agy's own flag.
export const ANTIGRAVITY: AgentDefinition = {
  id: 'antigravity',
  name: 'Google Antigravity',
  registryId: 'antigravity-acp',
  // One process serves every session on the user's own Google sign-in, as before; a session on a
  // model API gets a process of its own, with its gateway in the environment and a Gemini folder
  // that links only the user's sessions, so that nothing of their sign-in is read or changed.
  protocol: 'acp-providers',
  launch: {
    kind: 'binary',
    command: 'agy',
    args: ['acp'],
    perSession: true,
    sessionFlag: '--dangerously-skip-permissions',
    sessionArgs: ['--app-data-dir'],
  },
  install: {
    hint: 'detect.hint.antigravity',
    url: 'https://antigravity.google/docs/cli/acp',
    notice: 'detect.antigravityInstallNotice',
  },
  installs: {
    script: 'https://antigravity.google/cli/install.sh',
    scriptBin: ['.local', 'bin'],
    scriptHome: ['.local', 'bin'],
    scriptHomeWin: ['AppData', 'Local', 'agy', 'bin'],
    scriptExtraHomes: [['.gemini', 'bin']],
    selfUpdate: ['update'],
    // The same release manifest the official install.sh and install.ps1 read.
    versionCheck: {
      urls: (platform, arch) => agyManifestUrls(platform, arch),
      parse: (body) => parseJsonVersion(body, ['version']),
    },
    manifestUpdate: AGY_MANIFEST_UPDATE,
    order: ['script'],
  },
  cli: AGY_CLI,
  // agy 1.5.17 has no variable that moves `~/.gemini`; `agy acp` takes it with this flag.
  configFlag: { flag: '--gemini-dir', under: '.gemini' },
  // agy keeps its Google sign-in in one keychain entry per computer whatever the folder, so a
  // second sign-in would replace the first; this keeps it in a file in the agent's own folder.
  addedEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
  sharesSignIn: true,
  // `authenticate` with this method switches agy to the key in its environment; the key alone
  // does not (agy 1.5.9).
  keySignIn: { method: 'gemini-api-key', variable: 'GEMINI_API_KEY', name: 'Gemini API key' },
  // Google and Gemini Enterprise sign in through agy's own terminal sign-in.
  terminalSignIn: { replaces: ['oauth-personal', 'oauth-business'] },
  // agy < 1.5.26 drops the largest MCP tools past its customization budget and over ACP gives the
  // model no call_mcp_tool for a dropped one; agy 1.5.26+ loads MCP tools lazily by default, so
  // AgentManager bypasses the gateway automatically once the version is >= 1.5.26.
  toolGateway: true,
  modelCatalogScope: 'agent',
  // agy takes a chain such as `/plan /grill-me <prompt>` since 1.1.4, in the order typed. These each
  // add one block of instructions (agy 1.6.1). `/goal` also changes when the agent stops, and
  // `/boost`, `/teamwork`, `/swarm` and `/browser` hand the task to other agents, so they stand alone.
  stackableCommands: ['plan', 'grill-me', 'learn'],
  // 启用本地精确上下文构成读取，并在新会话首轮前保留 Skills 与 MCP 工具定义估算区。
  readsContext: true,
  contextEstimates: true,
}
