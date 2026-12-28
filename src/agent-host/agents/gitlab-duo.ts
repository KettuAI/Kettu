import type { AgentDefinition } from '../catalog'

// GitLab Duo CLI in its ACP mode, checked on 10.11.0 from the ACP Registry. Every platform target
// ships a bare executable with a SHA-256 digest; `duo` reads credentials from `GITLAB_TOKEN`, its
// own saved config (`duo config edit`), or `glab`.
export const GITLAB_DUO: AgentDefinition = {
  id: 'gitlab-duo',
  name: 'GitLab Duo',
  registryId: 'gitlab-duo',
  modelApi: { unsupported: 'vendor-cloud' },
  // `duo acp` keeps a single live session per process and initializes project namespace context
  // from its startup cwd, so each session runs in its own routed process.
  launch: { kind: 'binary', command: 'duo', args: ['acp'], perSession: true },
  // Kettu tracks updates through the ACP Registry, so the CLI's own startup check stays off.
  env: { GITLAB_DUO_UPDATE_CHECK: 'false' },
  install: {
    hint: 'detect.hint.archive',
    url: 'https://docs.gitlab.com/user/gitlab_duo_cli/use/#use-the-gitlab-duo-cli-in-an-acp-client',
    guide: 'https://docs.gitlab.com/user/gitlab_duo_cli/set_up/',
  },
  installs: {
    archive: {},
  },
  mcpConfig: { project: '.gitlab/duo/mcp.json', listCommand: '/mcp' },
  // Offered before `duo acp` initializes and when `glab` is absent; `duo acp`'s own
  // `local-credentials` method stays alongside it to retry `glab auth login` or `GITLAB_TOKEN`.
  terminalLogins: [
    {
      id: 'gitlab-duo-config',
      name: 'gitlabDuo.auth.config',
      description: 'gitlabDuo.auth.configDescription',
      args: ['config', 'edit'],
    },
  ],
  limitsReason: 'not-yet-supported',
}
