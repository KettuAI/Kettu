// The rows of Settings that say where memories are kept, as the change of the memory service's
// own settings each stands for.

import type { MemoryBackendId, MemoryLayer } from '@shared/memory'
import type { MemoryProvidersPatch } from '@shared/plugin-memory'
import type { SettingId, SettingScalar } from '@shared/settings-catalog'

const LAYER_ROW = 'memory.layerOverrides.'

/** What a row's new value changes; null for a row that is not one of memory. */
export function memoryRowPatch(id: SettingId, value: SettingScalar): MemoryProvidersPatch | null {
  if (id === 'memory.defaultBackend') {
    if (typeof value !== 'string') throw new Error('defaultBackend must be a string')
    return { defaultBackend: value as MemoryBackendId }
  }
  if (!id.startsWith(LAYER_ROW)) return null
  const layer = id.slice(LAYER_ROW.length) as MemoryLayer
  return {
    layerOverrides: { [layer]: value === null ? null : (String(value) as MemoryBackendId) },
  }
}
