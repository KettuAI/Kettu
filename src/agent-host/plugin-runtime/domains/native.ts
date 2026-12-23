// The program of its own a plugin brings, as its script starts, stops and writes to it. Kettu's
// part of it, such as starting it with the plugin, is in `native-programs.ts`.

import { NATIVE_PERMISSION } from '@shared/plugin-native'
import type { PluginHostParts } from '../../host/plugin-domains'
import type { PluginApiCall, PluginDomain } from '../call'

export type NativeDomainParts = Pick<PluginHostParts, 'native'>

export function nativeDomain(parts: () => NativeDomainParts): PluginDomain {
  const calls: Record<string, PluginApiCall> = {
    'native.start': {
      permission: NATIVE_PERMISSION,
      run: ({ pluginId }, args) => {
        none(args, 'native.start')
        return parts().native.start(pluginId)
      },
    },
    'native.stop': {
      permission: NATIVE_PERMISSION,
      run: ({ pluginId }, args) => {
        none(args, 'native.stop')
        return parts().native.stop(pluginId)
      },
    },
    'native.send': {
      permission: NATIVE_PERMISSION,
      run: ({ pluginId }, args) => {
        if (args.length > 1) throw new Error('native.send takes one value: the message')
        return parts().native.send(pluginId, args[0])
      },
    },
  }
  return {
    calls,
    start(ready) {
      void ready.then(() => parts().native.begin())
      return Promise.resolve()
    },
    loaded: (pluginId) => parts().native.scriptLoaded(pluginId),
    stopped: (pluginId) => parts().native.scriptStopped(pluginId),
    dispose: () => parts().native.dispose(),
  }
}

/** What is started is in the manifest, so an argument means the author expects something else. */
function none(args: readonly unknown[], call: string): void {
  if (args.some((arg) => arg !== undefined)) {
    throw new Error(`${call} takes no arguments: the manifest names the program under native`)
  }
}
