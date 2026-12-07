// ZCode 独立 CLI 协议驱动：由 AgentHost 托管运行 `zcode` 登录、登出与流式会话执行。

import type { HostedDriver } from '../driver'
import { ZCodeConnection } from './connection'

export const ZCODE_DRIVER: HostedDriver = {
  kind: 'hosted',
  connect: (context) => new ZCodeConnection(context),
}
