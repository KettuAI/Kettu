// Tells an agent once, with the next message, when a `ui` reply card block in its previous reply
// fell back to its table or plain text because it was written wrong. Sent only on the wire, so the
// user sees nothing of it.

import { findCard, type InstalledCard } from '@shared/market-cards'
import { startsWithCommand } from '@shared/prompt-blocks'
import { replyCardMistakes, type ReplyCardMode } from '@shared/reply-cards'
import type { UserContent } from '@shared/thread'
import type { PromptBlock } from '../connection'
import type { Live } from './live'

export interface SessionReplyCards {
  mode: ReplyCardMode
  cards: readonly InstalledCard[]
  /** False while the host's initial reply-card stores are still loading from disk. */
  ready?: boolean
}

export interface CardMistakesHost {
  replyCards(sessionId: string): SessionReplyCards | null
}

export interface PreparedCardMistakes {
  wire: PromptBlock[]
  acknowledge: () => void
  rollback: () => void
}

const noop = () => {}

function isSlashBlocks(blocks: readonly (PromptBlock | UserContent)[]): boolean {
  const first = blocks[0]
  return first?.type === 'text' && startsWithCommand(first.text)
}

function formatNote(mistakes: readonly string[]): string {
  return [
    '<kettu-reply-cards>',
    'A note from Kettu, not from the user: in your previous reply, a `ui` card block could not ' +
      'be rendered and fell back to its table:',
    ...mistakes.map((mistake) => `- ${mistake}`),
    'Do not reply to or apologize for this note; avoid repeating the mistake in future cards.',
    '</kettu-reply-cards>',
  ].join('\n')
}

export class CardMistakes {
  private readonly settled = new WeakMap<Live, Set<string>>()
  private readonly inFlight = new WeakMap<Live, Set<string>>()

  constructor(private readonly host: CardMistakesHost) {}

  /**
   * Prepends a hidden note for any unreported malformed `ui` blocks in the latest completed reply
   * segment before `currentEntryId`, returning per-delivery `acknowledge` and `rollback` closures
   * so concurrent steers cannot double-inject while a delivery is in flight. Slash commands leave
   * it for the next message.
   */
  with(
    live: Live,
    wire: PromptBlock[],
    slash = isSlashBlocks(wire),
    currentEntryId: string | null = null,
  ): PreparedCardMistakes {
    if (slash || live.record.origin === 'subagent') {
      return { wire, acknowledge: noop, rollback: noop }
    }
    const info = this.host.replyCards(live.id)
    if (!info || info.ready === false) return { wire, acknowledge: noop, rollback: noop }

    let done = this.settled.get(live)
    if (!done) {
      done = new Set()
      this.settled.set(live, done)
    }
    const flight = this.inFlight.get(live)

    const { order, byId } = live.thread
    if (info.mode === 'off') {
      for (let i = order.length - 1; i >= 0; i--) {
        const id = order[i]!
        if (id === currentEntryId) continue
        const entry = byId[id]
        if (entry?.kind === 'agent' && !entry.streaming) {
          done.add(id)
          break
        }
      }
      return { wire, acknowledge: noop, rollback: noop }
    }

    const agentEntries: { id: string; markdown: string }[] = []
    let sawCompletedAgent = false
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i]!
      if (id === currentEntryId) continue
      const entry = byId[id]
      if (!entry) continue
      if (
        sawCompletedAgent &&
        entry.kind === 'user' &&
        !entry.shown &&
        !isSlashBlocks(entry.content)
      ) {
        break
      }
      if (entry.kind === 'agent' && !entry.streaming) {
        if (done.has(id) || flight?.has(id)) break
        sawCompletedAgent = true
        agentEntries.push({ id, markdown: entry.markdown })
      }
    }
    if (agentEntries.length === 0) return { wire, acknowledge: noop, rollback: noop }

    const knownRefs = new Set(info.cards.map((card) => card.ref))
    const installed = (name: string) => findCard(info.cards, name)?.ref ?? null
    const mistakes: string[] = []
    const toMark = agentEntries.map((entry) => entry.id)
    for (const entry of agentEntries.reverse()) {
      const found = replyCardMistakes(entry.markdown, { installed, knownRefs })
      for (const item of found) {
        if (!mistakes.includes(item)) mistakes.push(item)
      }
    }
    if (mistakes.length === 0) {
      for (const id of toMark) done.add(id)
      return { wire, acknowledge: noop, rollback: noop }
    }
    let activeFlight = flight
    if (!activeFlight) {
      activeFlight = new Set()
      this.inFlight.set(live, activeFlight)
    }
    for (const id of toMark) activeFlight.add(id)
    let state: 'flight' | 'settled' | 'rolledBack' = 'flight'
    return {
      wire: [{ type: 'text', text: `${formatNote(mistakes)}\n\n` }, ...wire],
      acknowledge: () => {
        if (state !== 'flight') return
        state = 'settled'
        const currentFlight = this.inFlight.get(live)
        let currentDone = this.settled.get(live)
        if (!currentDone) {
          currentDone = new Set()
          this.settled.set(live, currentDone)
        }
        for (const id of toMark) {
          currentFlight?.delete(id)
          currentDone.add(id)
        }
      },
      rollback: () => {
        if (state !== 'flight') return
        state = 'rolledBack'
        const currentFlight = this.inFlight.get(live)
        for (const id of toMark) currentFlight?.delete(id)
      },
    }
  }
}
