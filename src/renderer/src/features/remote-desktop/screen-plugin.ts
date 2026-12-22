import { sharesScreen, type NativePluginRecord } from '@shared/native-plugins'
import { useNativePlugins } from '@renderer/features/marketplace/native-plugin-hooks'

/** The native plugin that shares this computer's screen, whichever one it is; null without one. */
export function useScreenPlugin(): { plugin: NativePluginRecord | null; loaded: boolean } {
  const { plugins, loading } = useNativePlugins()
  return { plugin: plugins.find(sharesScreen) ?? null, loaded: !loading }
}
