// Remote Desktop came as a plugin before it was part of the app. What an installed copy left is
// cleaned up once: its entry in the native plugins' registry, and its files.

import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { REMOTE_DESKTOP_ID } from '@shared/remote-desktop'
import { readJsonFile, writeFileAtomic } from '../json-file'

/**
 * Runs before the native plugins read their registry in `dir`. `turnOff` is called when the plugin
 * was not there or switched off, which kept the computer from being controlled whatever the
 * setting said.
 */
export async function retireFormerPlugin(dir: string, turnOff: () => void): Promise<void> {
  const file = join(dir, 'registry.json')
  const read = await readJsonFile(file)
  if (read.kind !== 'ok') return
  const registry = read.value as { plugins?: Record<string, unknown> } | null
  const entry = registry?.plugins?.[REMOTE_DESKTOP_ID] as
    { installed?: unknown; enabled?: unknown } | undefined
  if (!registry?.plugins || !entry) return
  if (!entry.installed || !entry.enabled) turnOff()
  const plugins = { ...registry.plugins }
  delete plugins[REMOTE_DESKTOP_ID]
  await writeFileAtomic(file, `${JSON.stringify({ ...registry, plugins }, null, 2)}\n`, 0o600)
  await rm(join(dir, REMOTE_DESKTOP_ID), { recursive: true, force: true })
}
