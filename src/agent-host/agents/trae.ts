import path from 'node:path'
import { CONFIG_VARIABLES } from '@shared/settings'
import { parseJsonVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'

// TRAE CLI in its ACP mode, checked on traecli 0.223.0. Its ACP mode declares only the enterprise
// sign-ins, so the personal one and the TRAE app's run `traecli login` in a terminal.
export const TRAE: AgentDefinition = {
  id: 'trae',
  name: 'TRAE CLI',
  registryId: 'trae',
  launch: { kind: 'binary', command: 'traecli', args: ['acp', 'serve'] },
  protocol: 'acp-providers',
  install: {
    hint: 'detect.hint.archive',
    url: 'https://docs.trae.cn/cli_agent-client-protocol',
    guide: 'https://docs.trae.cn/cli_get-started-with-trae-cli',
  },
  installs: {
    // The official installers. Off Windows the command lands in ~/.local/bin and its releases in
    // ~/.local/share/traecli; on Windows both live under %LOCALAPPDATA%.
    script: 'https://trae.cn/trae-cli/install.sh',
    scriptShell: 'sh',
    scriptWin: 'https://trae.cn/trae-cli/install.ps1',
    scriptBin: ['.local', 'bin'],
    scriptHome: ['.local', 'share', 'traecli'],
    scriptHomeWin: ['AppData', 'Local', 'Programs', 'TraeCLI', 'bin'],
    scriptExtraHomes: [['AppData', 'Local', 'TraeCLI']],
    selfUpdate: ['update'],
    // The stable channel's manifest the installers read.
    versionCheck: {
      urls: () => [
        'https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/public/stable/latest.json',
      ],
      parse: (body) => parseJsonVersion(body, ['version']),
    },
    order: ['script'],
  },
  // TRAE_HOME moves ~/.trae, and the CLI's own folder (sign-in, sessions, logs) with it unless
  // TRAECLI_HOME names another; an added agent sets both, so nothing of it is left in ~/.trae.
  configVariable: CONFIG_VARIABLES.trae,
  folderVariables: (folder) => ({ TRAECLI_HOME: path.join(folder, 'cli') }),
  // A folder's own config, its MCP servers included, loads only once the folder is trusted.
  mcpConfig: { project: '.trae/traecli.toml' },
  terminalLogins: [
    {
      id: 'trae-personal-login',
      name: 'trae.auth.personal',
      description: 'trae.auth.personalDescription',
      args: ['login', '--personal'],
    },
    {
      id: 'trae-app-login',
      name: 'trae.auth.fromApp',
      description: 'trae.auth.fromAppDescription',
      args: ['login', '--from-app'],
    },
  ],
  limitsReason: 'not-yet-supported',
}
