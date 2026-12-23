// What plugins ask of the system: the agent host passes a script's call on, checked, and this
// does it, or says why not in words for the plugin's author.

import { pluginSlotKey, type PluginSlotKey } from '@shared/plugin-slot-key'
import {
  NO_SYSTEM,
  pluginShortcut,
  pluginSystemCall,
  PLUGIN_CLIPBOARD_CHARS,
  type PluginSystemAnswer,
  type PluginSystemCall,
  type PluginSystemEvent,
} from '@shared/plugin-system'
import {
  findToggleWindowConflict,
  shortcutsEquivalentOnPlatform,
  toElectronAccelerator,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import type { GlobalShortcutRegistry } from './global-shortcut'
import { createLogger } from './log'

const log = createLogger('plugin-system')

/** The format password managers mark what they copy with, so no clipboard history keeps it. */
const CONCEALED = 'electron application/osclipboard;format="org.nspasteboard.ConcealedType"'
/** The most notifications of one plugin kept on screen; the oldest goes first. */
const MAX_SHOWN = 20

export interface PluginNoticeWords {
  title: string
  body: string
  /** The plugin's own title. */
  plugin: string
  /** Which of the plugin's kinds it is of; null for one without. */
  kind: PluginSlotKey | null
}

export interface ShownNotice {
  close(): void
}

export interface PluginSystemDeps {
  platform: NodeJS.Platform
  /** Where the system's own notifications, shortcuts and so on cannot be had now. */
  supports: { notify(): boolean; shortcuts(): boolean }
  /** Shows a notification as the user's settings have it; null when they keep it away. */
  notify(words: PluginNoticeWords, done: { clicked(): void; closed(): void }): ShownNotice | null
  openUrl(url: string): Promise<void>
  /** Opens a file that is inside `root` and runs nothing; throws for any other. */
  openFile(path: string, root: string): Promise<void>
  clipboard: {
    readText(): Promise<string>
    writeText(text: string): Promise<void>
    has(format: string): Promise<boolean>
  }
  registry: GlobalShortcutRegistry & { isRegistered(accelerator: string): boolean }
  /** The combinations the user has for Kettu itself. */
  ownShortcuts(): {
    overrides: CustomShortcutOverrides
    toggleWindow: string
    captureArea: string
    stop: string
  }
  tell(event: PluginSystemEvent): void
  /** Brings Kettu's window forward, for a click the plugin does not answer. */
  showKettu(): void
}

export class PluginSystem {
  private readonly shown = new Map<string, ShownNotice>()
  /** The plugin that holds each combination, by what the system knows it as. */
  private readonly held = new Map<string, { pluginId: string; shortcut: string }>()

  constructor(private readonly deps: PluginSystemDeps) {}

  /** Answers one call of the host; `value` is not trusted to be one. */
  async run(value: unknown): Promise<PluginSystemAnswer> {
    const call = pluginSystemCall(value)
    if (!call) return { ok: false, error: 'Kettu refused it: that is not something it does.' }
    try {
      return { ok: true, value: await this.answer(call) }
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    }
  }

  /** The host is gone, and every script with it. */
  hostStopped(): void {
    for (const accelerator of [...this.held.keys()]) this.free(accelerator)
  }

  dispose(): void {
    this.hostStopped()
    for (const notice of this.shown.values()) notice.close()
    this.shown.clear()
  }

  private async answer(
    call: PluginSystemCall,
  ): Promise<Extract<PluginSystemAnswer, { ok: true }>['value']> {
    const { deps } = this
    switch (call.kind) {
      case 'abilities':
        return {
          ...NO_SYSTEM,
          notify: deps.supports.notify(),
          open: true,
          clipboard: true,
          shortcuts: deps.supports.shortcuts(),
        }
      case 'notify':
        return this.notify(call)
      case 'open-url':
        await deps.openUrl(call.url)
        return null
      case 'open-file':
        await deps.openFile(call.path, call.root).catch((error: unknown) => {
          log.warn(`Did not open a file for a plugin: ${(error as Error).message}`)
          throw new Error(
            'Kettu cannot open that: it takes a file that exists inside the folder, and never a ' +
              'program, a script or a folder',
          )
        })
        return null
      case 'clipboard-read': {
        if (deps.platform === 'darwin' && (await deps.clipboard.has(CONCEALED))) {
          throw new Error('The clipboard holds a password, which plugins cannot read')
        }
        const text = await deps.clipboard.readText()
        if (text.length > PLUGIN_CLIPBOARD_CHARS) {
          throw new Error(`The clipboard holds more than ${PLUGIN_CLIPBOARD_CHARS} characters`)
        }
        return text
      }
      case 'clipboard-write':
        await deps.clipboard.writeText(call.text)
        return null
      case 'shortcut-register':
        this.register(call.pluginId, call.accelerator)
        return null
      case 'shortcut-unregister':
        this.unregister(call.pluginId, call.accelerator)
        return null
    }
  }

  private notify(call: Extract<PluginSystemCall, { kind: 'notify' }>): boolean {
    if (!this.deps.supports.notify()) {
      throw new Error('This computer shows no notifications; system.available() tells beforehand')
    }
    const { pluginId, id } = call
    const key = `${pluginId}:${id}`
    this.close(key)
    const own = [...this.shown.keys()].filter((each) => each.startsWith(`${pluginId}:`))
    for (const old of own.slice(0, own.length - MAX_SHOWN + 1)) this.close(old)
    let notice: ShownNotice | null = null
    const forget = (): void => {
      if (this.shown.get(key) === notice) this.shown.delete(key)
    }
    notice = this.deps.notify(
      {
        title: call.title,
        body: call.body,
        plugin: call.plugin,
        kind: call.noticeKind === undefined ? null : pluginSlotKey(pluginId, call.noticeKind),
      },
      {
        clicked: () => {
          forget()
          if (call.answers) this.deps.tell({ kind: 'notification-clicked', pluginId, id })
          else this.deps.showKettu()
        },
        closed: forget,
      },
    )
    if (!notice) return false
    this.shown.set(key, notice)
    return true
  }

  private close(key: string): void {
    const notice = this.shown.get(key)
    this.shown.delete(key)
    notice?.close()
  }

  private register(pluginId: string, shortcut: string): void {
    const { platform, registry } = this.deps
    if (!this.deps.supports.shortcuts()) {
      throw new Error(
        'This desktop lets no app hold a combination for every app; system.available() tells beforehand',
      )
    }
    // Checked again for this computer, since a combination may be the system's own only here.
    const checked = pluginShortcut(shortcut, platform)
    if ('error' in checked) throw new Error(checked.error)
    const own = this.deps.ownShortcuts()
    const conflict =
      findToggleWindowConflict(shortcut, own.overrides, platform, {
        stopShortcut: own.stop,
        captureAreaShortcut: own.captureArea,
      }) !== null ||
      (own.toggleWindow !== '' &&
        shortcutsEquivalentOnPlatform(shortcut, own.toggleWindow, platform))
    if (conflict) throw new Error(`Kettu uses ${shortcut} itself. Let the user pick another one`)
    const accelerator = toElectronAccelerator(shortcut, platform)
    const holder = this.held.get(accelerator)
    if (holder?.pluginId === pluginId) return
    const taken = `${shortcut} is taken by another app or plugin. Let the user pick another one`
    if (holder || registry.isRegistered(accelerator)) throw new Error(taken)
    const done = registry.register(accelerator, () =>
      this.deps.tell({ kind: 'shortcut', pluginId, accelerator: shortcut }),
    )
    if (!done) throw new Error(taken)
    this.held.set(accelerator, { pluginId, shortcut })
  }

  private unregister(pluginId: string, shortcut: string | undefined): void {
    for (const [accelerator, holder] of [...this.held]) {
      if (holder.pluginId !== pluginId) continue
      if (shortcut === undefined || holder.shortcut === shortcut) this.free(accelerator)
    }
  }

  private free(accelerator: string): void {
    this.held.delete(accelerator)
    try {
      this.deps.registry.unregister(accelerator)
    } catch (error) {
      log.warn(`Could not free ${accelerator}: ${String(error)}`)
    }
  }
}
