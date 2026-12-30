import type { TFunction } from 'i18next'
import { plainCell, type ReplyCard } from '@shared/reply-cards'
import type { ThreadState } from '@shared/thread'
import { useThreadsStore } from '@renderer/stores/threads'
import { draftAnswerOf } from './draft-names'
import { readFields } from './read-fields'
import { readQuestions } from './readers'

// What became of a card is read from the thread itself: the user's next message. So a card is
// answered on every computer that shows the thread, and after a restart.

/** The user's next message after each entry of a thread, by the thread's order. */
const nextByOrder = new WeakMap<readonly string[], Map<string, string | null>>()

function saidAfter(state: ThreadState, entryId: string): string | null {
  let known = nextByOrder.get(state.order)
  if (!known) nextByOrder.set(state.order, (known = new Map()))
  let next = known.get(entryId)
  if (next === undefined) {
    const from = state.order.indexOf(entryId)
    next =
      from < 0
        ? null
        : (state.order.slice(from + 1).find((id) => {
            const entry = state.byId[id]
            return entry?.kind === 'user' && !entry.kettu && !entry.shown && !entry.from
          }) ?? null)
    known.set(entryId, next)
  }
  const entry = next === null ? undefined : state.byId[next]
  if (entry?.kind !== 'user') return null
  return entry.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
}

/** What the user said next after the reply `entryId`; null while they said nothing. */
export function useSaidAfter(sessionId: string | null, entryId: string | null): string | null {
  return useThreadsStore((s) => {
    const state = sessionId === null ? null : s.replicas[sessionId]?.state
    return state && entryId !== null ? saidAfter(state, entryId) : null
  })
}

/** The cards that ask something, which are over once the conversation went on without them. */
const ASKS: ReadonlySet<string> = new Set(['choice', 'ask'])
/** The cards that wait for the user, and so carry buttons. */
export const WAITS: ReadonlySet<string> = new Set(['choice', 'ask', 'form', 'todo', 'draft'])

/** Whether a choice card lets the user pick more than one. */
export const manyOf = (card: ReplyCard): boolean =>
  /^(?:many|multi|multiple|多选|yes|true)$/i.test(card.set.pick ?? '')

/**
 * The answer a card folds to, given what the user said next: null while it still stands open, and
 * empty when the conversation went on without an answer to it.
 */
export function answerOf(
  card: ReplyCard,
  said: string | null,
  t: TFunction<'session'>,
  draftName: string | null = null,
): string | null {
  if (said === null || !WAITS.has(card.type)) return null
  return answered(card, said.trim(), t, draftName) ?? (ASKS.has(card.type) ? '' : null)
}

function answered(
  card: ReplyCard,
  said: string,
  t: TFunction<'session'>,
  draftName: string | null,
): string | null {
  const literal = card.type === 'choice' && card.set.literal === 'true'
  const names = card.rows.map((row) => (literal ? (row[0] ?? '') : plainCell(row[0] ?? '')))
  switch (card.type) {
    case 'choice': {
      // Its one option may hold a separator, and part of it may be another option.
      if (literal && !manyOf(card) && names.includes(said)) return said
      const parts = new Set([said, ...said.split(/\s*[、,，;；\n]\s*/)])
      const picked = names.filter((name) => parts.has(name))
      return picked.length > 0 ? picked.join(t('cards.listSeparator')) : null
    }
    case 'ask': {
      const lines = said.split(/\r?\n/)
      let next = 0
      const answers = readQuestions(card).map(({ text }) => {
        const prefix = `${text} `
        const index = lines.findIndex((line, i) => i >= next && line.startsWith(prefix))
        if (index < 0) return undefined
        next = index + 1
        return lines[index]!.slice(prefix.length)
      })
      return answers.length > 0 && answers.every((answer) => answer !== undefined)
        ? answers.join(' · ')
        : null
    }
    case 'form': {
      const lines = said.split('\n')
      const values = readFields(card).map(({ name }) => {
        const line = lines.find((one) => one.startsWith(`- ${name}: `))
        return line && `${name} ${line.slice(name.length + 4)}`
      })
      return values.length > 0 && values.every(Boolean) ? values.join(' · ') : null
    }
    case 'todo': {
      const done = names.filter((name) => said.includes(name))
      // Little but the names of what is done; on another computer it may be in another language.
      const rest = done.reduce((left, name) => left.replace(name, ''), said)
      if (done.length === 0 || rest.length > 24 + done.length * 2) return null
      return done.length === names.length
        ? t('cards.todo.all', { count: names.length })
        : t('cards.todo.some', { count: done.length })
    }
    case 'draft':
      return draftAnswerOf(card, said, t, draftName)
    default:
      return null
  }
}
