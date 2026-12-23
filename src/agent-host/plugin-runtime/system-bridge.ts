// The host's end of what plugins ask of the system: main does it, so each call goes there with
// one answer awaited, and main tells what the user did after.

import type { HostToMain } from '@shared/host-control'
import {
  pluginSystemAnswer,
  pluginSystemEvent,
  type PluginSystemAnswer,
  type PluginSystemCall,
  type PluginSystemEvent,
} from '@shared/plugin-system'

const ANSWER_MS = 15_000

export class PluginSystemBridge {
  private readonly waiting = new Map<number, (answer: PluginSystemAnswer) => void>()
  private next = 1
  private listener: ((event: PluginSystemEvent) => void) | null = null

  constructor(private readonly send: (message: HostToMain) => void) {}

  /** What the user did with a notification or a combination goes to `listener`. */
  onEvent(listener: (event: PluginSystemEvent) => void): void {
    this.listener = listener
  }

  /** Asks main, and gives what it answered; throws why it did not do it. */
  async ask(call: PluginSystemCall): Promise<Extract<PluginSystemAnswer, { ok: true }>['value']> {
    const callId = this.next++
    const answer = await new Promise<PluginSystemAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(callId)
        resolve({ ok: false, error: 'The computer did not answer in time' })
      }, ANSWER_MS)
      this.waiting.set(callId, (value) => {
        clearTimeout(timer)
        resolve(value)
      })
      this.send({ type: 'host:plugin-system', callId, call })
    })
    if (!answer.ok) throw new Error(answer.error)
    return answer.value
  }

  /** `plugin-system-result`, which is not trusted to be one. */
  answered(callId: number, value: unknown): void {
    const resolve = this.waiting.get(callId)
    if (!resolve) return
    this.waiting.delete(callId)
    resolve(
      pluginSystemAnswer(value) ?? { ok: false, error: 'The computer gave no answer Kettu knows' },
    )
  }

  /** `plugin-system-event`, which is not trusted to be one. */
  happened(value: unknown): void {
    const event = pluginSystemEvent(value)
    if (event) this.listener?.(event)
  }

  dispose(): void {
    for (const resolve of this.waiting.values()) {
      resolve({ ok: false, error: 'Kettu is closing' })
    }
    this.waiting.clear()
  }
}
