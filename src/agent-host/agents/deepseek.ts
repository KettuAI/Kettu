import type { AgentDefinition } from '../catalog'
import { CONFIG_VARIABLES } from '@shared/settings'

// DeepSeek Harness runs through its own SDK interface, `dsh --profile sdk`, one process per
// session. Its wire has no version to negotiate and changes between releases, so Kettu installs
// `@deepseek-ai/dsh` from npm and accepts the checked 0.2.x, 0.3.x and 0.4.x release lines. The
// registry does not list it.
export const DEEPSEEK: AgentDefinition = {
  id: 'deepseek',
  name: 'DeepSeek Harness',
  registryId: 'deepseek-harness',
  protocol: 'dsh-sdk',
  launch: {
    kind: 'package',
    package: '@deepseek-ai/dsh',
    command: 'dsh',
    fromVendor: true,
    updates: '~0.2.2-rc.2 || ~0.3.0-rc.2 || ~0.4.0-rc.1',
  },
  requiresNode: '>=24.22.3',
  install: {
    hint: 'detect.hint.deepseek',
    url: 'https://github.com/deepseek-ai/deepseek-harness',
    guide: 'https://github.com/deepseek-ai/deepseek-harness#run',
  },
  // Its docs list `npx` and a desktop app, no global install, so only Kettu's copy is offered.
  configVariable: CONFIG_VARIABLES.deepseek,
}
