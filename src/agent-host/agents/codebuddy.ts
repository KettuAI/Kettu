import type { AgentDefinition } from '../catalog'
import { CONFIG_VARIABLES } from '@shared/settings'

export const CODEBUDDY: AgentDefinition = {
  id: 'codebuddy',
  protocol: 'acp-providers',
  limitsReason: 'harness-does-not-offer',
  reportsAccount: true,
  readsContext: true,
  name: 'Codebuddy Code',
  registryId: 'codebuddy-code',
  launch: {
    kind: 'package',
    package: '@tencent-ai/codebuddy-code',
    command: 'codebuddy',
    args: ['--acp'],
    // CodeBuddy Code's ACP server keeps a single active session, admission slot, and prompt loop
    // per connection: concurrent session/new or session/load overwrites its admission deferred and
    // times out after 120 s, and opening a second session mid-turn disrupts the running prompt.
    // Run each session in its own process via the session router (staying in the home directory).
    perSession: true,
    // Hidden option-probe sessions pass this flag through the session router so CodeBuddy skips
    // writing empty session transcripts on disk during `session/new`.
    sessionFlag: '--no-session-persistence',
  },
  install: {
    hint: 'detect.hint.node',
    url: 'https://nodejs.org/en/download',
    guide: 'https://cnb.cool/codebuddy/codebuddy-code',
  },
  // The package managers its install page lists, checked on 2026-11-21; its scripts differ by site.
  installs: { brew: 'Tencent-CodeBuddy/tap/codebuddy-code', npm: '@tencent-ai/codebuddy-code' },
  configVariable: CONFIG_VARIABLES.codebuddy,
  // Its browser and WeChat sign-in lives in a file under the user's application data, not in the
  // agent's folder. In memory, the process never reads it, so an added agent uses only its own key.
  addedEnv: { CODEBUDDY_CREDENTIALS_IN_MEMORY: '1' },
}
