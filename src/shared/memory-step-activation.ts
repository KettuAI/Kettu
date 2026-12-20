import type { MemoryWriteEntry } from './thread'

export type MemoryStepActivationTarget =
  | { kind: 'bot-memory-doc'; botId: string; entryId: string }
  | { kind: 'bot-memory-column'; botId: string }
  | { kind: 'project-memory'; projectPath: string; memoryId: string }

export interface MemoryStepActivationInput {
  entry: Pick<MemoryWriteEntry, 'layer' | 'action' | 'status' | 'memoryId'>
  botId: string | null
  projectPath: string | null
}

/**
 * Resolves what clicking a direct memory write step (`MemoryStep`) should open, or `null` when
 * the entry no longer exists (undone remember/update, standing forget, or non-step proposal) or
 * has no openable target.
 */
export function resolveMemoryStepActivation({
  entry,
  botId,
  projectPath,
}: MemoryStepActivationInput): MemoryStepActivationTarget | null {
  if (entry.status !== 'written' && entry.status !== 'undone') return null
  const undone = entry.status === 'undone'
  // The entry is present after a remember or update that stands, or a forget taken back.
  const exists = entry.action === 'forget' ? undone : !undone
  if (!exists) return null

  const memoryId = entry.memoryId !== null && entry.memoryId.trim() !== '' ? entry.memoryId : null

  if (entry.layer === 'bot') {
    if (!botId) return null
    if (memoryId !== null) {
      return { kind: 'bot-memory-doc', botId, entryId: memoryId }
    }
    return { kind: 'bot-memory-column', botId }
  }

  if (entry.layer === 'project') {
    if (memoryId !== null && projectPath !== null) {
      return { kind: 'project-memory', projectPath, memoryId }
    }
    return null
  }

  return null
}

export interface MemoryStepBotViewSnapshot {
  mainKind: string
  mainBotId: string | null
  settingsOpen: boolean
  botManageOpen: boolean
}

export interface MemoryStepNavigationActions {
  getBotView: () => MemoryStepBotViewSnapshot
  openBot: (botId: string) => void
  openBotMemoryDoc: (target: { botId: string; mode: 'edit'; entryId: string; from: 'chat' }) => void
  openBotMemoryColumn: (botId: string) => void
  openProjectMemory: (projectPath: string, memoryId: string) => void
}

/**
 * Executes a resolved `MemoryStep` activation target. For Bot targets, switches to the Bot
 * workbench first only when not already viewing that Bot's chat, then opens either the exact
 * Bot memory document or the Bot's right-hand Memory column.
 */
export function activateMemoryStepTarget(
  target: MemoryStepActivationTarget,
  actions: MemoryStepNavigationActions,
): void {
  if (target.kind === 'project-memory') {
    actions.openProjectMemory(target.projectPath, target.memoryId)
    return
  }

  const view = actions.getBotView()
  const alreadyInBotChat =
    view.mainKind === 'bot' &&
    view.mainBotId === target.botId &&
    !view.settingsOpen &&
    !view.botManageOpen
  if (!alreadyInBotChat) {
    actions.openBot(target.botId)
  }

  if (target.kind === 'bot-memory-doc') {
    actions.openBotMemoryDoc({
      botId: target.botId,
      mode: 'edit',
      entryId: target.entryId,
      from: 'chat',
    })
  } else {
    actions.openBotMemoryColumn(target.botId)
  }
}
