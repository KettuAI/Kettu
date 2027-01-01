// Small checks of a Bot's sessions.

import type { BotSessionRef } from '@shared/bots'
import type { SessionRecord } from '../storage'

export function isExternalBotSource(kind: BotSessionRef['sourceKind']): boolean {
  return kind === 'channel' || kind === 'routine' || kind === 'webhook'
}

/**
 * Strips Bot-owned metadata from a copied `bot_work` session record and marks copies from an
 * unregistered Bot workspace as no-project (`scratch: true`) while keeping their working folder.
 */
export function clearCopiedBotWorkKeys(
  record: SessionRecord,
  carried: boolean,
  copiedAsScratch: boolean,
): void {
  for (const key of [
    'bot',
    'botDelivery',
    'botResumedAt',
    'startedBy',
    'remoteStartedBy',
    'turnOrigin',
    'turnLevel',
    'turnRole',
    'botTurnRestore',
    'continued',
    'queue',
    'rewound',
    'noRewind',
    'noForkRewind',
    'carried',
    'pinnedAt',
    'pinScope',
    'archivedAt',
    'settledAt',
    'organizationRevision',
    'unarchivedAt',
    'draftedOn',
    'leftSubSessions',
    'routine',
    'task',
    'stepAllowedPaths',
    'stepPathBase',
    'interrupted',
    'sessionAlwaysAllow',
    'botOutsideOnly',
    'botDroppedCalls',
    'waitingDecisions',
    'memorySentAt',
    'promptPrefixRef',
    'promptPrefixSnapshot',
  ] as const) {
    delete record[key]
  }
  if (copiedAsScratch) {
    record.scratch = true
    delete record.projectOwner
  }
  if (!carried) return
  for (const key of [
    'configDir',
    'cache',
    'model',
    'config',
    'suggestRoute',
    'memorySentTo',
    'systemPromptSentTo',
  ] as const) {
    delete record[key]
  }
}

/**
 * Asks a Bot work session to save what it learned in the turn that finishes its work, so it costs
 * no extra turn. When bound to a registered project, routes project-specific facts to
 * `layer: "project"` and keeps only cross-project Bot preferences, responsibilities, and user
 * communication habits in `layer: "bot"`; otherwise keeps the default `layer: "bot"` guidance.
 * Outside work that may only read has its `layer: "bot"` writes wait for the user's card.
 */
export function botMemoryOnFinish(external: boolean, hasProject: boolean): string {
  if (!hasProject) {
    return (
      'When this work is done, in the same last turn, save what you learned that will help this ' +
      "Bot's later work (where things are, what worked, what to avoid) with `remember` at layer " +
      'bot, or update the entry that already covers it; skip it when nothing new was learned, and ' +
      'never save secrets or the details of this one job. ' +
      (external
        ? 'This work came from outside: while it may only read, each write is shown to the user as ' +
          'a card and saved only once they accept; above that it is saved at once and the user can undo it.'
        : 'The write is saved at once; the user sees it in the thread and can undo it.')
    )
  }
  return (
    'When this work is done, in the same last turn, save what you learned with `remember` (or ' +
    'update the entry that already covers it), routing each fact by scope: write facts specific ' +
    'to this project (architecture, where things are, build/test paths, code conventions, what ' +
    'worked or to avoid here) to layer "project"; write to layer "bot" only cross-project ' +
    "collaboration preferences, this Bot's responsibilities and workflows, or the user's " +
    'communication habits. Skip it when nothing new was learned, and never save secrets or the ' +
    'details of this one job. ' +
    (external
      ? 'This work came from outside: while it may only read, each write to layer "bot" is shown ' +
        'to the user as a card and saved only once they accept; above that, and to layer ' +
        '"project", writes are saved at once and can be undone from the thread.'
      : 'The write is saved at once; the user sees it in the thread and can undo it.')
  )
}
