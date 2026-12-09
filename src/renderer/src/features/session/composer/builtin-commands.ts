import type { TFunction } from 'i18next'
import type { SlashCommand } from '@shared/thread'

const NONE: SlashCommand[] = []

/**
 * Kettu 内置本地命令（绝不发送给底层模型）：
 * - `/btw`：在有侧聊的会话中发起侧聊提问；
 * - `/swarm board`：在已存在 Swarm 的会话（含 Worker 子会话）中本地打开右侧 Swarm 面板。
 */
export function builtinCommands(
  sideChat: boolean,
  t: TFunction<'composer'>,
  options?: { hasSwarm?: boolean },
): SlashCommand[] {
  const hasSwarm = options?.hasSwarm === true
  if (!sideChat && !hasSwarm) return NONE
  const list: SlashCommand[] = []
  if (hasSwarm) {
    list.push({
      name: 'swarm board',
      description: t('slash.swarmBoardDesc'),
      source: { kind: 'kettu' },
    })
  }
  if (sideChat) {
    list.push({ name: 'btw', description: t('attachments.btw'), source: { kind: 'kettu' } })
  }
  return list
}
