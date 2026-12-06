// Skills 终端目录受管软链同步的共享类型定义。

import type { AgentId } from './thread'

/** 单个 Agent 的外部终端 Skills 目录同步状态行。 */
export interface SkillTerminalRow {
  agentId: AgentId
  /** 目标终端 Skills 目录的绝对路径（如 ~/.claude/skills、~/.agents/skills）。 */
  dir: string
  /** 是否开启 Kettu 受管软链同步。 */
  on: boolean
  /** 当前已由 Kettu 受管软链同步的技能数量。 */
  syncedCount: number
  /** 目录中因已存在用户自有同名目录/文件而被保护跳过的技能名。 */
  conflicts: string[]
  /** 读写或创建软链失败时的可读错误原因，无错误时为 null。 */
  error: string | null
}
