// A copy of where direct connections may listen, beside settings.json. A settings.json that cannot
// be read falls back to the defaults, which listen on every address, so a computer the owner had
// restricted would open up. This file is read then, and only then.

import { join } from 'node:path'
import { readListen, type DirectListen } from '@shared/remote/listen'
import { readJsonFile } from './json-file'

const VERSION = 1

export function directListenPath(userDataPath: string): string {
  return join(userDataPath, 'direct-listen.json')
}

export interface DirectListenFile {
  version: typeof VERSION
  listen: DirectListen
}

export function directListenFile(listen: DirectListen): DirectListenFile {
  return { version: VERSION, listen }
}

/**
 * The copy as it was last saved; undefined when there is none, as nothing was ever picked. A copy
 * that cannot be read listens nowhere: that it exists says something was picked.
 */
export async function readDirectListen(userDataPath: string): Promise<DirectListen | undefined> {
  const read = await readJsonFile(directListenPath(userDataPath))
  if (read.kind === 'missing') return undefined
  if (read.kind !== 'ok') return []
  const { value } = read
  if (typeof value !== 'object' || value === null || !('listen' in value)) return []
  return readListen(value.listen)
}

/** Whether settings.json, as parsed JSON, can be taken at its word on where to listen. */
export function saysWhereToListen(raw: unknown): boolean {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!isObject(raw) || !Number.isInteger(raw.version) || (raw.version as number) < 1) return false
  if (raw.remote === undefined) return true
  if (!isObject(raw.remote)) return false
  const { direct } = raw.remote
  if (direct === undefined) return true
  if (!isObject(direct)) return false
  return direct.listen === undefined || direct.listen === null || Array.isArray(direct.listen)
}
