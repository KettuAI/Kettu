// What a Bot channel's plugin is given to send: the text, and the files with it where the plugin
// declares that it sends files. Files that do not go are counted in a line under the text, so the
// chat knows something is missing.

import { PluginRequestError, type PluginHookReply } from '@shared/plugin-host'
import { botChannelTrigger, PLUGIN_BOT_CHANNEL_EVENTS } from '@shared/plugin-bot-channels'
import { t } from '../../i18n'
import type { OutboundFile, OutboundFileRef } from '../../plugin-runtime/outbound-files'
import type { InstalledBotChannel } from '../../plugins/service'
import type { LogFn } from '../../storage'
import type { BotChannelPluginTransport } from './manager'

/** The files to go with a message: those read for it, and how many more cannot go. */
export interface ChannelMessageFiles {
  ready: readonly OutboundFile[]
  unsent: number
  /** Waits for the plugin to send a reply without files too. */
  confirm?: boolean
}

interface OutgoingEvent {
  payload: { body: string }
}

type WithFiles<E extends OutgoingEvent> = E & { payload: { files?: OutboundFileRef[] } }

export class ChannelOutbox {
  constructor(
    private readonly plugins: BotChannelPluginTransport,
    private readonly log?: LogFn,
  ) {}

  /** Whether the channel's plugin sends the files of a message. */
  takesFiles(item: InstalledBotChannel): boolean {
    return item.channel.capabilities?.outboundFiles === true && this.plugins.lendFiles !== undefined
  }

  /**
   * Hands a reply to the plugin. One with files waits until the plugin has sent it, since the files
   * are lent only that long, and fails with what the plugin's listener threw. So does a confirmed
   * one without files.
   */
  async reply<E extends OutgoingEvent>(
    item: InstalledBotChannel,
    event: E,
    files?: ChannelMessageFiles,
  ): Promise<void> {
    const { sent, ready } = this.prepare(item, event, files)
    if (ready.length === 0 && !(files?.confirm && this.plugins.hookReply)) {
      await this.plugins.deliver(
        item.pluginId,
        botChannelTrigger(item.channel.id),
        PLUGIN_BOT_CHANNEL_EVENTS.reply,
        sent,
      )
      return
    }
    const reply = await (ready.length > 0
      ? this.lend(item, PLUGIN_BOT_CHANNEL_EVENTS.reply, sent, ready)
      : this.ask(item, PLUGIN_BOT_CHANNEL_EVENTS.reply, sent, true).catch((error: unknown) => {
          // A listener still running may yet send it, so it must not be offered again.
          if (!(error instanceof PluginRequestError) || error.code !== 'timeout') throw error
          this.log?.('warn', `${item.pluginId} is still sending a reply, which counts as sent`)
          return null
        }))
    if (reply?.errors[0] !== undefined) throw new Error(reply.errors[0])
  }

  /** Asks the plugin to send a message of its own accord, with what its listeners answered. */
  async send<E extends OutgoingEvent>(
    item: InstalledBotChannel,
    event: E,
    files?: ChannelMessageFiles,
  ): Promise<PluginHookReply> {
    const { sent, ready } = this.prepare(item, event, files)
    return ready.length === 0
      ? this.ask(item, PLUGIN_BOT_CHANNEL_EVENTS.send, sent)
      : this.lend(item, PLUGIN_BOT_CHANNEL_EVENTS.send, sent, ready)
  }

  /** The event as it goes, and the files that go with it. */
  private prepare<E extends OutgoingEvent>(
    item: InstalledBotChannel,
    event: E,
    files: ChannelMessageFiles | undefined,
  ): { sent: E; ready: readonly OutboundFile[] } {
    if (!files) return { sent: event, ready: [] }
    const ready = this.takesFiles(item) ? files.ready : []
    const unsent = files.unsent + files.ready.length - ready.length
    if (unsent === 0) return { sent: event, ready }
    const note = t('bot.channel.reply.filesUnsent', { count: unsent })
    const body = event.payload.body ? `${event.payload.body}\n\n${note}` : note
    return { sent: { ...event, payload: { ...event.payload, body } }, ready }
  }

  private lend<E extends OutgoingEvent>(
    item: InstalledBotChannel,
    name: string,
    event: E,
    files: readonly OutboundFile[],
  ): Promise<PluginHookReply> {
    return this.plugins.lendFiles!(item.pluginId, files, (refs) => {
      const sent: WithFiles<E> = { ...event, payload: { ...event.payload, files: refs } }
      return this.ask(item, name, sent, true)
    })
  }

  private async ask(
    item: InstalledBotChannel,
    name: string,
    payload: unknown,
    longer = false,
  ): Promise<PluginHookReply> {
    const trigger = botChannelTrigger(item.channel.id)
    if (this.plugins.hookReply) {
      // Uploads, and replies the owner waits to see sent, have as long as an action.
      return this.plugins.hookReply(
        item.pluginId,
        trigger,
        name,
        payload,
        longer ? 'action' : 'call',
      )
    }
    return {
      answers: await this.plugins.hook(item.pluginId, trigger, name, payload),
      errors: [],
    }
  }
}

/** What the record of a message keeps of its files: names and sizes, never what is in them. */
export interface AuditedFiles {
  /** How many were to go with it. */
  asked: number
  sent: { name: string; size: number }[]
}

export function auditedFiles(files: ChannelMessageFiles): AuditedFiles {
  return {
    asked: files.ready.length + files.unsent,
    sent: files.ready.map((file) => ({ name: file.name, size: file.bytes.byteLength })),
  }
}

export function parseAuditedFiles(raw: Record<string, unknown>): AuditedFiles {
  const list: unknown[] = Array.isArray(raw.sent) ? raw.sent : []
  const sent = list.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const { name, size } = item as Record<string, unknown>
    return typeof name === 'string' && typeof size === 'number' ? [{ name, size }] : []
  })
  return { asked: typeof raw.asked === 'number' ? raw.asked : sent.length, sent }
}
