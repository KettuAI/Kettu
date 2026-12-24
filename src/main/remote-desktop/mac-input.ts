// What a Mac needs besides the input itself.
//
// A key or click comes with the modifiers it was pressed with. macOS takes the modifiers of the last
// event for the ones held now, and gives them to whatever is entered next: after a Cmd+V, a plain
// Enter is a Cmd+Enter. A keyboard also lets go of the modifier, so this does it too. And it lets go
// of what is still held when the device leaves, which the program does by itself only on Windows.

import { setTimeout as delay } from 'node:timers/promises'
import type {
  RemoteDesktopHostToPluginControl,
  RemoteDesktopInputEvent,
  RemoteDesktopModifier,
  RemoteDesktopMouseButton,
} from '@shared/remote-desktop'

const KEYS: Record<RemoteDesktopModifier, readonly [string, string]> = {
  meta: ['MetaLeft', 'MetaRight'],
  ctrl: ['ControlLeft', 'ControlRight'],
  alt: ['AltLeft', 'AltRight'],
  shift: ['ShiftLeft', 'ShiftRight'],
}
const MODIFIERS = Object.keys(KEYS) as RemoteDesktopModifier[]
/**
 * How long macOS may take to notice that a modifier went up. What is entered within a millisecond
 * or two still gets it.
 */
const SETTLE_MS = 12

type Message = RemoteDesktopHostToPluginControl

const modifierOf = (code: string): RemoteDesktopModifier | undefined =>
  MODIFIERS.find((name) => KEYS[name].includes(code))

const keyUp = (code: string): RemoteDesktopInputEvent => ({
  kind: 'key',
  code,
  action: 'up',
  modifiers: [],
})

/** What one device sends, on its way to the program that enters it. */
export class MacInput {
  private readonly keys = new Set<string>()
  private readonly buttons = new Set<RemoteDesktopMouseButton>()
  /** The modifiers macOS takes for held because the last event came with them. */
  private left = new Set<RemoteDesktopModifier>()
  private ctrlIsCommand = true
  private sending: Promise<void> = Promise.resolve()
  private settledAt = 0

  constructor(private readonly write: (message: Message) => Promise<void>) {}

  /** Sends `message` with what it needs, after everything before it. */
  send(message: Message): Promise<void> {
    return this.queue(this.plan(message))
  }

  /** Lets go of everything that is held. */
  release(): Promise<void> {
    return this.queue(this.releaseAll())
  }

  private queue(messages: Message[]): Promise<void> {
    const sent = this.sending.then(async () => {
      for (const message of messages) {
        const event = message.type === 'input' ? message.event : null
        const left = this.settledAt - performance.now()
        if (event && left > 0) await delay(left)
        await this.write(message)
        if (event?.kind === 'key' && event.action !== 'down' && modifierOf(event.code)) {
          this.settledAt = performance.now() + SETTLE_MS
        }
      }
    })
    this.sending = sent.catch(() => {})
    return sent
  }

  private plan(message: Message): Message[] {
    switch (message.type) {
      case 'input':
        return this.enter(message.event).map((event) => ({ type: 'input', event }))
      case 'session.start':
        this.ctrlIsCommand = message.mapPrimaryModifier
        return [message]
      case 'session.setModifierMap': {
        const released = this.releaseAll()
        this.ctrlIsCommand = message.mapPrimaryModifier
        return [...released, message]
      }
      case 'input.releaseAll':
      case 'session.selectDisplay':
        return [...this.releaseAll(), message]
      // Once it only watches, nothing it sends is entered.
      case 'session.setMode':
        return message.mode === 'view' ? [...this.releaseAll(), message] : [message]
      case 'video.pause':
        return message.paused ? [...this.releaseAll(), message] : [message]
      default:
        return [message]
    }
  }

  private releaseAll(): Message[] {
    const events: RemoteDesktopInputEvent[] = [
      ...[...this.buttons].map((button): RemoteDesktopInputEvent => ({
        kind: 'mouseButton',
        button,
        action: 'up',
      })),
      ...this.lift(),
      ...[...this.keys].reverse().map(keyUp),
    ]
    this.buttons.clear()
    this.keys.clear()
    this.left.clear()
    return events.map((event) => ({ type: 'input', event }))
  }

  private enter(event: RemoteDesktopInputEvent): RemoteDesktopInputEvent[] {
    const own = this.modifiersOf(event)
    const before = own.size === 0 && this.startsAnew(event) ? this.lift() : []
    this.track(event)
    if (own.size > 0) this.left = own
    const over = (event.kind === 'key' || event.kind === 'mouseButton') && event.action !== 'down'
    return [...before, event, ...(over ? this.lift() : [])]
  }

  /**
   * Whether nothing that is still held can have to do with it. Browsers on a Mac do not say when a
   * key is let go of while Cmd is down, so a shortcut may be over without a word.
   */
  private startsAnew(event: RemoteDesktopInputEvent): boolean {
    if (event.kind === 'mouseMove' || event.kind === 'mouseMoveRel') return this.buttons.size === 0
    return !('action' in event && event.action === 'up')
  }

  private track(event: RemoteDesktopInputEvent): void {
    if (event.kind === 'mouseButton') {
      if (event.action === 'down') this.buttons.add(event.button)
      else this.buttons.delete(event.button)
    }
    if (event.kind !== 'key') return
    if (event.action === 'down') this.keys.add(event.code)
    else this.keys.delete(event.code)
    // macOS takes back the modifier of a modifier key that goes up.
    const modifier = modifierOf(event.code)
    if (modifier && event.action !== 'down') this.left.delete(modifier)
  }

  /** Lets go of the modifiers that came with an event, except where their key is down. */
  private lift(): RemoteDesktopInputEvent[] {
    const over = [...this.left].filter((name) => !KEYS[name].some((code) => this.keys.has(code)))
    for (const name of over) this.left.delete(name)
    return over.map((name) => keyUp(KEYS[name][0]))
  }

  /** The modifiers the program gives the event. */
  private modifiersOf(event: RemoteDesktopInputEvent): Set<RemoteDesktopModifier> {
    const named = 'modifiers' in event ? (event.modifiers ?? []) : []
    const command = this.ctrlIsCommand && !named.includes('meta')
    return new Set(named.map((name) => (name === 'ctrl' && command ? 'meta' : name)))
  }
}
