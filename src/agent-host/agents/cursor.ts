import { CURSOR_OPTIONS_FRESHNESS } from '../agent-manager/options-freshness'
import type { AgentDefinition } from '../catalog'

export const CURSOR: AgentDefinition = {
  id: 'cursor',
  modelApi: { unsupported: 'vendor-models-only' },
  name: 'Cursor',
  reportsAccount: true,
  registryId: 'cursor',
  // 新版 cursor-agent 已不再支持 `--disable-project-configs`，启动 ACP 与执行 login/about 子命令统一省略该参数。
  launch: { kind: 'binary', command: 'cursor-agent', args: ['acp'] },
  install: {
    hint: 'detect.hint.cursor',
    url: 'https://cursor.com/docs/cli/acp',
  },
  // The registry ships Cursor only as a platform archive.
  installs: {
    archive: {},
  },
  optionsFreshness: CURSOR_OPTIONS_FRESHNESS,
}
