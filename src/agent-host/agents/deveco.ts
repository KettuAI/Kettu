import type { AgentDefinition } from '../catalog'

// DevEco Code in its ACP mode, checked on 0.3.1. It is built on OpenCode, with its commands,
// variables and files under its own names. It carries no added agents: DEVECO_CONFIG_DIR moves only
// its configuration, while its sign-in and sessions stay in ~/.local/share/deveco.
export const DEVECO: AgentDefinition = {
  id: 'deveco',
  name: 'DevEco Code',
  registryId: 'deveco',
  launch: { kind: 'binary', command: 'deveco', args: ['acp'] },
  // Kettu updates it through npm, so its own updater stays off.
  env: { DEVECO_DISABLE_AUTOUPDATE: '1' },
  // It runs a folder's plugins and MCP servers at `session/new`.
  protocol: 'acp-folders',
  folderConfigOff: { DEVECO_DISABLE_PROJECT_CONFIG: '1' },
  requiresNode: '>=22',
  // The package also names Linux, but its publisher builds no program for it.
  builds: { darwin: ['arm64', 'x64'], win32: ['x64'] },
  install: {
    hint: 'detect.hint.archive',
    url: 'https://www.npmjs.com/package/@deveco/deveco-code',
    guide: 'https://www.npmjs.com/package/@deveco/deveco-code',
  },
  installs: { npm: '@deveco/deveco-code' },
  // The method it declares names OpenCode's command, `opencode auth login`.
  terminalLogins: [
    {
      id: 'deveco-login',
      name: 'deveco.auth.huawei',
      description: 'deveco.auth.huaweiDescription',
      args: ['auth', 'login'],
      replaces: ['opencode-login'],
    },
  ],
  limitsReason: 'not-yet-supported',
}
