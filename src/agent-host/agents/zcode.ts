import { ZCODE_OPTIONS_FRESHNESS } from '../agent-manager/options-freshness'
import { CONFIG_VARIABLES } from '@shared/settings'
import type { AgentDefinition } from '../catalog'
import { ZCODE_CLI } from '../installed-cli'
import { ZCODE_PAGE_SIGN_INS } from '../zcode/auth'

// ZCode（zai-org/ZCode）CLI Harness：同时支持独立 ZCode CLI 与 ZCode Desktop 自带 CLI
// （`resources/glm/zcode.cjs` + `ELECTRON_RUN_AS_NODE=1` 与内置/个人 provider config 环境变量），
// 通过 `zcode-cli` 宿主驱动直接复用其 OAuth 订阅登录（Z.AI / BigModel）、PAT 自动换证与多账号隔离目录
// （ZCODE_DATA_BASE_DIR）。
export const ZCODE: AgentDefinition = {
  id: 'zcode',
  name: 'ZCode',
  registryId: 'zcode',
  protocol: 'zcode-cli',
  launch: { kind: 'binary', command: 'zcode', args: [] },
  install: {
    hint: 'detect.hint.zcode',
    url: 'https://github.com/zai-org/ZCode',
  },
  cli: ZCODE_CLI,
  configVariable: CONFIG_VARIABLES.zcode,
  reportsAccount: true,
  // 默认实例与 ZCode Desktop 共用 ~/.zcode/v2/credentials.json；新增实例通过 ZCODE_DATA_BASE_DIR 自动隔离。
  sharesSignIn: true,
  pageSignIns: ZCODE_PAGE_SIGN_INS,
  limitsReason: 'not-yet-supported',
  mcpConfig: { project: '.zcode/config.json' },
  optionsFreshness: ZCODE_OPTIONS_FRESHNESS,
}
