// What plugins do with a message on its way to the agent: change or hold what the user wrote, and
// attach to it. Only a message the user wrote is offered, and never as one of the agent's own
// commands. A command they picked, their attachments and what they added from elsewhere stay with
// the message whatever a plugin answers.

import { PROMPT_BYTES } from '@shared/attachments'
import type { SessionSummary } from '@shared/agent-host'
import { splitPrompt, startsWithCommand } from '@shared/prompt-blocks'
import type { PluginAttached, ThreadEntry, UserContent } from '@shared/thread'
import type { PluginRewritten } from '@shared/thread-plugins'
import { blockBytes } from '../attachments'
import { promptBlocks, type PromptBlock } from '../connection'
import { notFound } from '../errors'
import { attachmentText, type PluginAttachment, type PluginMessage } from '../plugin-runtime/hooks'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { opensWithCommand } from './prompt-queue'

export type SentMessage = Extract<ThreadEntry, { kind: 'user' }>

export interface PluginMessagesHost {
  readonly deps: SessionManagerDeps
  summary(sessionId: string): SessionSummary
  revive(sessionId: string): Promise<Live>
  /** `content` with one of Kettu's commands at its start expanded, as when it is sent. */
  expanded(live: Live, content: UserContent[]): Promise<UserContent[]>
  queue(sessionId: string, content: UserContent[], portId?: string): Promise<unknown>
}

/** Who a message is from, as its thread entry or its place in the queue says. */
export type OfferedMessage = Pick<
  SentMessage,
  'content' | 'approval' | 'kettu' | 'from' | 'rewritten' | 'channel'
>

/** A message no plugin changed or held has none of `rewritten` and `held`. */
export interface Offered {
  content: UserContent[]
  rewritten?: PluginRewritten
  /** What the plugins asked attached, and which ones are not asked again. */
  attached: PluginAttachment[]
  asked: ReadonlySet<string>
}

export interface HeldMessage {
  held: { pluginId: string; plugin: string; reason: string }
}

const joined = (content: readonly UserContent[]): string =>
  content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n')

/** `content` with `text` as its one text, first; none when it is empty. */
function withText(content: readonly UserContent[], text: string, settled?: true): UserContent[] {
  const rest = content.filter((part) => part.type !== 'text')
  if (text.trim() === '') return rest
  return [{ type: 'text', text, ...(settled ? { asWritten: settled } : {}) }, ...rest]
}

/** A changed message's content as the user wrote it, with all it carried. */
export function asWritten(
  content: readonly UserContent[],
  rewritten: PluginRewritten,
  settled?: true,
): UserContent[] {
  const { blocks } = splitPrompt(joined(content))
  return withText(content, `${rewritten.original}${blocks}`, settled)
}

/** What goes with a message besides its text, as the plugins that may change it are told. */
function attachmentsOf(content: readonly UserContent[]): PluginMessage['attachments'] {
  return content.flatMap((part): PluginMessage['attachments'] => {
    if (part.type !== 'ref') return []
    const { ref } = part
    if (ref.kind === 'attachment') return [{ kind: ref.attachment.type, name: ref.attachment.name }]
    if (ref.kind === 'unsupported') return [{ kind: ref.kind, name: ref.label }]
    return [{ kind: ref.kind, name: ('name' in ref && ref.name) || ref.kind }]
  })
}

export class PluginMessages {
  constructor(private readonly host: PluginMessagesHost) {}

  /** Whether plugins hear of the message at all: one the user wrote in a session of theirs. */
  private mine(live: Live, message: Omit<OfferedMessage, 'content'>): boolean {
    return (
      live.record.origin === 'user' &&
      message.approval === undefined &&
      message.kettu === undefined &&
      message.from === undefined
    )
  }

  /**
   * Whether plugins that may change the message are shown it. One that came over a chat channel is
   * not the composer's to get back, and one that was changed already, or that the user sent again as
   * they wrote it, is settled. Asked before anything waits, so without
   * such a plugin a message goes out as if there were none.
   */
  offers(live: Live, message: OfferedMessage): boolean {
    const { content } = message
    return (
      this.host.deps.plugins?.wants('session.beforeSend') === true &&
      this.mine(live, message) &&
      message.channel === undefined &&
      message.rewritten === undefined &&
      !content.some((part) => part.type === 'text' && part.asWritten) &&
      !opensWithCommand(promptBlocks(content), live.thread.session.commands)
    )
  }

  /**
   * Shows the message to the plugins that may change it, before anything of it goes to the agent.
   * Null when none was asked.
   */
  async offer(live: Live, message: OfferedMessage): Promise<Offered | HeldMessage | null> {
    const { plugins } = this.host.deps
    const { content } = message
    if (!plugins || !this.offers(live, message)) return null
    const parts = splitPrompt(joined(content))
    const result = await plugins.rewrite(this.host.summary(live.id), {
      text: parts.text,
      command: parts.command.trim() || null,
      attachments: attachmentsOf(content),
    })
    if (result.held) return { held: result.held }
    const { attached, asked, by, text } = result
    if (asked.size === 0) return null
    const same = { content: [...content], attached, asked }
    if (by.length === 0) return same
    if (parts.command === '' && startsWithCommand(text)) {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id}: a plugin turned the message into a command, which was ignored`,
      )
      return same
    }
    return {
      content: await this.host.expanded(
        live,
        withText(content, `${parts.command}${text}${parts.blocks}`),
      ),
      rewritten: { original: `${parts.command}${parts.text}`, by },
      attached,
      asked,
    }
  }

  /**
   * What plugins attach to a message, as blocks after what the user wrote, and what the message
   * shows of it: the items the user mentioned, what `offered` holds already, and the answers of
   * the plugins it did not ask.
   */
  async attachments(
    live: Live,
    message: OfferedMessage,
    wire: readonly PromptBlock[],
    offered: Offered | null,
  ): Promise<{ blocks: PromptBlock[]; attached: PluginAttached[] } | null> {
    const { plugins } = this.host.deps
    if (!plugins || !this.mine(live, message)) return null
    const mentioned = message.content.flatMap((item) =>
      item.type === 'ref' && item.ref.kind === 'plugin' ? [item.ref] : [],
    )
    // Agent control commands are not offered to the hooks, while skill and task-bearing slash
    // invocations still are; anything the user explicitly mentioned always goes.
    const hooked =
      plugins.wants('session.beforeSend') && !opensWithCommand(wire, live.thread.session.commands)
    if (!hooked && mentioned.length === 0) return null
    const text = wire.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
    const summary = this.host.summary(live.id)
    const [chosen, hooks] = await Promise.all([
      mentioned.length > 0 ? plugins.mentions(summary, mentioned) : [],
      hooked ? plugins.attachments(summary, text, offered?.asked) : [],
    ])
    return this.fitting(wire, [...chosen, ...(offered?.attached ?? []), ...hooks])
  }

  /** What still fits beside what the message holds, which counts toward the prompt's limit. */
  fitting(
    wire: readonly PromptBlock[],
    given: readonly PluginAttachment[],
  ): { blocks: PromptBlock[]; attached: PluginAttached[] } | null {
    let bytes = wire.reduce((sum, block) => sum + blockBytes(block), 0)
    const blocks: PromptBlock[] = []
    const byPlugin = new Map<string, PluginAttached>()
    for (const item of given) {
      const block: PromptBlock = { type: 'text', text: attachmentText(item) }
      bytes += blockBytes(block)
      if (bytes > PROMPT_BYTES) break
      blocks.push(block)
      const group = byPlugin.get(item.pluginId) ?? {
        pluginId: item.pluginId,
        plugin: item.plugin,
        items: [],
      }
      group.items.push({
        ...(item.title === undefined ? {} : { title: item.title }),
        text: item.text,
        ...(item.failed === undefined ? {} : { failed: item.failed }),
        ...(item.detail === undefined ? {} : { detail: item.detail }),
      })
      byPlugin.set(item.pluginId, group)
    }
    return blocks.length === 0 ? null : { blocks, attached: [...byPlugin.values()] }
  }

  /**
   * Sends a message plugins changed again, as the user wrote it and with all it carried; no plugin
   * is asked to change it this time. It waits its turn as any message sent now would.
   */
  async sendOriginal(sessionId: string, entryId: string, portId?: string): Promise<void> {
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'user' || !entry.rewritten || !this.mine(live, entry)) {
      throw notFound('No message a plugin changed has this id')
    }
    await this.host.queue(sessionId, asWritten(entry.content, entry.rewritten, true), portId)
  }
}
