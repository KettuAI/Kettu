import type { AgentDefinition } from '../catalog'

// Doubao CLI in its ACP mode, checked on @bytedance/doubao-cli 2.42.1. The npm package downloads
// its native runtime during postinstall, so Kettu installs it globally through npm rather than as
// an `--ignore-scripts` adapter package.
export const DOUBAO: AgentDefinition = {
  id: 'doubao',
  name: 'Doubao CLI',
  registryId: 'doubao',
  modelApi: { unsupported: 'vendor-cloud' },
  launch: { kind: 'binary', command: 'doubao', args: ['acp', 'serve'] },
  // Suppress the interactive update prompt while running under Kettu.
  env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
  requiresNode: '>=18',
  // artifacts.json in @bytedance/doubao-cli 2.42.1 ships native runtimes for these four targets.
  builds: { darwin: ['arm64'], linux: ['arm64', 'x64'], win32: ['x64'] },
  install: {
    hint: 'detect.hint.archive',
    url: 'https://www.doubao.com/work/docs/zh-cn/doubao-cli',
    guide: 'https://www.doubao.com/work/docs/zh-cn/doubao-cli',
  },
  installs: { npm: '@bytedance/doubao-cli' },
  // 2.41.1 declares no authMethods; 2.42.1 declares a terminal method that re-invokes `doubao`
  // with DOUBAO_CLI_ACP_LOGIN=1. Running `doubao login` works consistently before and after
  // initialize across both versions.
  terminalLogins: [
    {
      id: 'doubao-login',
      name: 'doubao.auth.login',
      description: 'doubao.auth.loginDescription',
      args: ['login'],
      replaces: ['doubao-login'],
    },
  ],
  limitsReason: 'not-yet-supported',
}
