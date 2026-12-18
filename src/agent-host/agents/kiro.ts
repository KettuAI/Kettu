import path from 'node:path'
import { CONFIG_VARIABLES } from '@shared/settings'
import { parseJsonVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'

// Kiro CLI in its ACP mode, checked on kiro-cli 3.11.0. Signed out, it declares a terminal sign-in
// (`kiro-cli acp --login`) to a client that runs one, and refuses sessions until it is done.
export const KIRO: AgentDefinition = {
  id: 'kiro',
  modelApi: { unsupported: 'vendor-models-only' },
  name: 'Kiro CLI',
  registryId: 'kiro',
  launch: { kind: 'binary', command: 'kiro-cli', args: ['acp'] },
  // Kiro CLI trusts every folder by default and runs its hooks, agents and MCP servers. Untrusted,
  // it runs none of them and ignores the folder's settings file (3.9.0); the flag is taken only
  // with the v3 engine named, which a bare `acp` picks anyway where it runs.
  protocol: 'acp-folders',
  folderConfigOffArgs: {
    args: ['--agent-engine=v3', '--workspace-trust=untrusted'],
    since: '3.9.0',
  },
  install: {
    hint: 'detect.hint.archive',
    url: 'https://kiro.dev/docs/cli/acp/',
    guide: 'https://kiro.dev/docs/getting-started/installation/',
  },
  installs: {
    // The official installers: a script that puts `kiro-cli` in ~/.local/bin, and an MSI on Windows.
    script: 'https://cli.kiro.dev/install',
    scriptWin: 'https://cli.kiro.dev/install.ps1',
    scriptBin: ['.local', 'bin'],
    scriptHome: ['.local', 'bin'],
    selfUpdate: ['update'],
    // The same manifest both installers read.
    versionCheck: {
      urls: () => ['https://prod.download.cli.kiro.dev/stable/latest/manifest.json'],
      parse: (body) => parseJsonVersion(body, ['version']),
    },
    archive: {},
    order: ['script', 'archive'],
  },
  // KIRO_HOME moves ~/.kiro: settings, agents, MCP servers, skills, steering and sessions. The
  // sign-in stays in data.sqlite3 under the user's data folder whatever KIRO_HOME says, so an added
  // agent also gets the database of its own folder, or it would share the default agent's sign-in.
  configVariable: CONFIG_VARIABLES.kiro,
  folderVariables: (folder) => ({
    KIRO_TEST_DB_PATH: path.join(folder, 'data', 'data.sqlite3'),
  }),
  mcpConfig: { project: '.kiro/settings/mcp.json' },
  limitsReason: 'not-yet-supported',
}
