// The programs plugins bring, wired to the host, and the user's requests that start them.

import path from 'node:path'
import type { PluginProgramContract } from '@shared/plugin-native'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { commandLine } from '../plugin-runtime/command-line'
import { pluginPrograms } from '../plugin-runtime/domains/process'
import { NativePrograms } from '../plugin-runtime/native-programs'
import { clearLeftFoldersLater } from '../plugin-runtime/program-folders'
import type { PluginPrograms } from '../plugin-runtime/programs'
import type { Handlers } from '../rpc'
import type { PluginDomains, PluginHostParts } from './plugin-domains'

/** What keeps the scripts that may run in step with the plugins that are on. */
interface ScriptSync {
  whenReady(): Promise<void>
  readonly syncing: boolean
}

export interface PluginNativeHost {
  programs: NativePrograms
  /** Turns a plugin on or off, and lets what was held down start again. */
  setEnabled(
    pluginId: string,
    enabled: boolean,
    acceptRecall?: string,
  ): Promise<InstalledKettuPlugin>
  handlers: Pick<Handlers, 'plugins.setEnabled' | 'plugins.reload' | keyof PluginProgramContract>
}

export function createPluginNative(
  parts: () => PluginHostParts,
  scripts: ScriptSync,
  domains: Pick<PluginDomains, 'listed'>,
): PluginNativeHost {
  clearLeftFoldersLater()
  let made: PluginPrograms | null = null
  const programs = new NativePrograms({
    // Apart from what `process.start` runs, which ends with the script and not with the program.
    get programs() {
      return (made ??= pluginPrograms(parts))
    },
    plugins: {
      installed: () => parts().plugins.nativePlugins(),
      ready: (pluginId) => parts().plugins.readyProgram(pluginId),
      firstStart: (pluginId) => parts().plugins.programFirstStart(pluginId),
      ran: (pluginId) => parts().plugins.programRan(pluginId),
    },
    wake: async (pluginId, trigger) => {
      await scripts.whenReady()
      await parts().pluginHost.activate(pluginId, trigger)
    },
    loaded: (pluginId) => parts().pluginHost.loaded(pluginId),
    loading: (pluginId) => parts().pluginHost.loading(pluginId),
    deliver: (pluginId, event, payload) =>
      parts()
        .pluginHost.deliverEvent(pluginId, event, payload)
        .catch((error: unknown) =>
          parts().log(
            'warn',
            `Could not deliver ${event} to ${pluginId}: ${(error as Error).message}`,
          ),
        ),
    started: (pluginId, file) =>
      parts().activity.record(pluginId, {
        kind: 'command',
        target: commandLine(path.basename(file), [], false, (line) => parts().redact(line)),
      }),
    log: (pluginId, level, text) => parts().pluginHost.recordLog(pluginId, level, text),
    changed: () => {
      // The end of a sync tells the windows itself.
      if (!scripts.syncing) parts().hub.broadcast({ type: 'plugins.changed' })
    },
  })
  /** After a change of the user's that lets a script and a program that were held down run again. */
  const again = async (pluginId: string): Promise<InstalledKettuPlugin> => {
    await parts().pluginHost.enable(pluginId)
    await domains.listed()
    programs.revive(pluginId)
    return parts().plugins.view(pluginId)
  }
  const setEnabled: PluginNativeHost['setEnabled'] = async (pluginId, enabled, acceptRecall) => {
    const plugin = await parts().plugins.setEnabled(pluginId, enabled, acceptRecall)
    await scripts.whenReady()
    return enabled ? again(pluginId) : plugin
  }
  return {
    programs,
    setEnabled,
    handlers: {
      'plugins.setEnabled': ({ pluginId, enabled, acceptRecall }) =>
        setEnabled(pluginId, enabled, acceptRecall),
      'plugins.reload': async ({ pluginId }) => {
        await parts().plugins.reload(pluginId)
        await scripts.whenReady()
        return again(pluginId)
      },
      'plugins.startProgram': async ({ pluginId }) => {
        await programs.startByUser(pluginId)
        return parts().plugins.view(pluginId)
      },
    },
  }
}
