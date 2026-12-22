import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import type { SlotPlugin } from './entry'

export function openPluginHome({ surface, hostId }: SlotPlugin): void {
  openPluginPage(surface.pluginId, { hostId })
}
