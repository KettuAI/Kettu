// A model, effort or other option picked while the session's agent is not open: it is kept with the
// thread and given to the agent as the next message opens it, without opening it for the choice.

import type { ConfigOption, ThreadEntry } from '@shared/thread'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import { isTakeoverCarry } from './fork'
import type { Live } from './live'

/**
 * Whether a choice of the user waits for the next message. A permission mode does not: it counts
 * only once the agent has taken it, so the session is opened for it.
 */
export function waitsForMessage(live: Live, option: ConfigOption): boolean {
  const { status } = live.thread.session
  return (
    option.category !== 'mode' &&
    !live.connection &&
    !live.attaching &&
    !live.turn &&
    (status === 'closed' || status === 'failed')
  )
}

/** Notes that the option's value is one its agent has not taken yet, also one just taking over. */
export function keepChoice(record: SessionRecord, optionId: string, value: string | boolean): void {
  if (isTakeoverCarry(record.carry)) {
    record.carry = { ...record.carry, values: { ...record.carry.values, [optionId]: value } }
  }
  record.keptChoices = [...new Set([...(record.keptChoices ?? []), optionId])]
}

/**
 * The notices for kept choices the opened agent did not take, with its reason in `refused`; they
 * count as settled from here on. `asked`: the values it was given, by option.
 */
export function refusedChoices(
  record: SessionRecord,
  asked: Readonly<Record<string, string | boolean>>,
  config: readonly ConfigOption[],
  refused: ReadonlyMap<string, string>,
): Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'>[] {
  const kept = record.keptChoices ?? []
  delete record.keptChoices
  return kept.flatMap((id) => {
    const wanted = asked[id]
    const option = config.find((item) => item.id === id)
    if (wanted === undefined || !option || option.value === wanted) return []
    // A level the model lacks goes to the nearest one, which is no failure.
    if (option.category !== 'model' && !refused.has(id)) return []
    const nameOf = (value: string | boolean): string =>
      (option.type === 'select' && option.choices?.find((c) => c.value === value)?.name) ||
      String(value)
    return [
      {
        kind: 'notice' as const,
        severity: 'error' as const,
        title: t('notice.choiceRefused.title', { option: option.name, value: nameOf(wanted) }),
        description: t('notice.choiceRefused.description', {
          reason: refused.get(id) ?? t('notice.choiceRefused.notOffered'),
          current: nameOf(option.value),
        }),
      },
    ]
  })
}
