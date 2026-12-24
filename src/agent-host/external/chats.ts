// What an external account's connection remembers of each chat it has open: which conversation it
// is, which of its messages the thread already has, and which of the user's own are still to be
// recognized when they are read back. Kept in one file per account, so a restart adds nothing twice.

import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from '../storage'
import { list, record, text, time } from './types'

const SEEN = 600
const PENDING = 20
/** How long a message sent from here may take to be read back. */
const PENDING_MS = 24 * 60 * 60 * 1000

export interface PendingEcho {
  text: string
  ref: string | null
  at: number
}

export interface ExternalChat {
  /** The conversation's id at the service. */
  conversation: string
  /** Its messages up to now were read once, so what comes later is new. */
  imported: boolean
  seen: Set<string>
  pending: PendingEcho[]
  usedAt: number
}

export class ExternalChats {
  private readonly chats = new Map<string, ExternalChat>()
  private saving: Promise<void> = Promise.resolve()
  private due = false

  constructor(
    private readonly file: string,
    private readonly now: () => number,
    private readonly log: (message: string) => void,
  ) {}

  async load(): Promise<void> {
    let saved: unknown
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'))
    } catch {
      return
    }
    for (const [id, value] of Object.entries(record(record(saved).chats))) {
      const chat = record(value)
      const conversation = text(chat.conversation)
      if (!conversation || this.chats.has(id)) continue
      const seen = Array.isArray(chat.seen) ? chat.seen : []
      this.chats.set(id, {
        conversation,
        imported: chat.imported === true,
        seen: new Set(seen.filter((one): one is string => typeof one === 'string')),
        pending: list(chat.pending).flatMap((one) =>
          typeof one.text === 'string'
            ? [{ text: one.text, ref: text(one.ref), at: time(one.at) ?? 0 }]
            : [],
        ),
        usedAt: time(chat.usedAt) ?? 0,
      })
    }
  }

  get(id: string): ExternalChat | undefined {
    return this.chats.get(id)
  }

  open(id: string, conversation: string): ExternalChat {
    const known = this.chats.get(id)
    if (known?.conversation === conversation) return known
    const chat: ExternalChat = {
      conversation,
      imported: false,
      seen: new Set(),
      pending: [],
      usedAt: this.now(),
    }
    this.chats.set(id, chat)
    this.save()
    return chat
  }

  forget(id: string): void {
    if (this.chats.delete(id)) this.save()
  }

  /** The chats used last, the latest first. */
  latest(): [string, ExternalChat][] {
    return [...this.chats].sort(([, a], [, b]) => b.usedAt - a.usedAt)
  }

  see(chat: ExternalChat, id: string): void {
    chat.seen.delete(id)
    chat.seen.add(id)
    while (chat.seen.size > SEEN) chat.seen.delete(chat.seen.values().next().value!)
  }

  expect(chat: ExternalChat, echo: PendingEcho): void {
    const from = this.now() - PENDING_MS
    chat.pending = [...chat.pending.filter((one) => one.at > from), echo].slice(-PENDING)
    this.save()
  }

  save(): void {
    if (this.due) return
    this.due = true
    this.saving = this.saving
      .then(() => {
        this.due = false
        const chats = Object.fromEntries(
          [...this.chats].map(([id, chat]) => [id, { ...chat, seen: [...chat.seen] }]),
        )
        return writeFileAtomic(this.file, JSON.stringify({ version: 1, chats }))
      })
      .catch((error: unknown) => this.log(`Could not save its chats: ${(error as Error).message}`))
  }

  flush(): Promise<void> {
    return this.saving
  }
}
