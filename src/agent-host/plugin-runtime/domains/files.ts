// Files in the projects, and anywhere on the computer with the wider permission.

import type { PluginHostParts } from '../../host/plugin-domains'
import { flag, oneOf, options, optionalText, text, whole, type Args } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { PlaceFiles, READ_DEFAULT_BYTES, READ_MAX_BYTES, type WriteMode } from '../place-files'
import { PlaceTree } from '../place-tree'
import { PlaceWatches, type PlaceWatchesDeps } from '../place-watch'
import { FILE_PLACE_KEYS, type Spot } from '../places'
import { PluginStops } from '../stops'

const READ = 'files.read'
const WRITE = 'files.write'
const QUERY_CHARS = 1_000
const VERSION_CHARS = 200
const CURSOR_CHARS = 8_192
const LIST_DEFAULT = 1_000
const LIST_MAX = 5_000
const SEARCH_DEFAULT = 200
const SEARCH_MAX = 1_000

export type FilesDomainParts = Pick<
  PluginHostParts,
  | 'platform'
  | 'homeDir'
  | 'userDataPath'
  | 'projects'
  | 'sessions'
  | 'agents'
  | 'env'
  | 'plugins'
  | 'files'
  | 'pluginHost'
  | 'trash'
  | 'tell'
  | 'log'
>

export interface FilesDomainOptions {
  between?(real: string): Promise<void>
  watch?: PlaceWatchesDeps['watch']
  /** Moves an entry on its disk, for the test of two disks. */
  rename?(from: string, to: string): Promise<void>
}

interface Engine extends PlaceEngine {
  files: PlaceFiles
  tree: PlaceTree
  watches: PlaceWatches
}

export function filesDomain(
  parts: () => FilesDomainParts,
  settings: FilesDomainOptions = {},
): PluginDomain {
  const stops = new PluginStops((pluginId) => parts().pluginHost.loaded(pluginId))
  let made: Engine | null = null
  const engine = (): Engine => {
    if (made) return made
    const base = placeEngine(parts, settings)
    made = {
      ...base,
      files: new PlaceFiles(base.paths, () => parts().files),
      tree: new PlaceTree(
        base.paths,
        () => parts().files,
        (paths) => parts().trash(paths),
        settings.rename,
      ),
      watches: new PlaceWatches(base.paths, {
        platform: parts().platform,
        files: () => parts().files,
        tell: (pluginId, payload) => parts().tell(pluginId, 'files.changed', payload),
        log: (level, message) => parts().log(level, message),
        ...(settings.watch ? { watch: settings.watch } : {}),
      }),
    }
    return made
  }

  /** The options of a call and the path they name. */
  const ask = async (
    context: PluginCallContext,
    value: unknown,
    more: readonly string[],
    { whole: root = false } = {},
  ): Promise<{ o: Readonly<Args>; spot: Spot }> => {
    const o = options(value, [...FILE_PLACE_KEYS, 'path', ...more])
    const { pluginId, permissions } = context
    return { o, spot: await engine().places.spot(o, permissions, { whole: root, pluginId }) }
  }

  /** The two paths of a move or a copy. */
  const pair = async (
    context: PluginCallContext,
    value: unknown,
  ): Promise<{ from: Spot; to: Spot; replace: boolean }> => {
    const o = options(value, ['from', 'to', 'replace'])
    const spot = async (key: 'from' | 'to'): Promise<Spot> => {
      if (o[key] === undefined) {
        throw new Error(
          `${key} must say where: { project, path }, { session, path } or { setting, path }`,
        )
      }
      const at = options(o[key], [...FILE_PLACE_KEYS, 'path'], key)
      const { pluginId, permissions } = context
      return engine().places.spot(at, permissions, { pluginId })
    }
    return { from: await spot('from'), to: await spot('to'), replace: flag(o, 'replace') }
  }

  const calls: Record<string, PluginApiCall> = {
    'files.stat': {
      permission: READ,
      run: async (context, args) => {
        const { spot } = await ask(context, args[0], [], { whole: true })
        return engine().tree.stat(spot)
      },
    },
    'files.list': {
      permission: READ,
      run: async (context, args) => {
        const { o, spot } = await ask(context, args[0], ['recursive', 'limit', 'cursor'], {
          whole: true,
        })
        const limit = whole(o, 'limit', 1, LIST_MAX, LIST_DEFAULT)
        const cursor = optionalText(o, 'cursor', CURSOR_CHARS) ?? null
        const { tree } = engine()
        const recursive = flag(o, 'recursive')
        const page = recursive
          ? await tree.listAll(spot, limit, cursor)
          : { ...(await tree.list(spot, limit, cursor)), more: false }
        context.record?.({ kind: 'file-read', target: targetOf(spot) })
        return { entries: page.items, nextCursor: page.nextCursor, more: page.more }
      },
    },
    'files.read': {
      permission: READ,
      run: async (context, args) => {
        const { o, spot } = await ask(context, args[0], ['as', 'offset', 'length'])
        const part = await engine().files.read(spot, {
          as: oneOf(o, 'as', ['text', 'base64']) ?? 'text',
          offset: whole(o, 'offset', 0, Number.MAX_SAFE_INTEGER, 0),
          length: whole(o, 'length', 1, READ_MAX_BYTES, READ_DEFAULT_BYTES),
        })
        context.record?.({
          kind: 'file-read',
          target: targetOf(spot),
          received: (part.nextOffset ?? Math.max(part.size, part.offset)) - part.offset,
        })
        return part
      },
    },
    'files.write': {
      permission: WRITE,
      run: async (context, args) => {
        const { o, spot } = await ask(context, args[0], ['text', 'base64', 'mode', 'version'])
        const mode: WriteMode = oneOf(o, 'mode', ['replace', 'create', 'append']) ?? 'replace'
        const version = optionalText(o, 'version', VERSION_CHARS)
        if (mode === 'create' && version !== undefined) {
          throw new Error("version is for a file that is there: leave it out with mode 'create'")
        }
        const bytes = contentOf(o)
        const written = await engine().files.write(spot, bytes, mode, version)
        context.record?.({ kind: 'file-write', target: targetOf(spot), sent: bytes.length })
        return written
      },
    },
    'files.mkdir': {
      permission: WRITE,
      run: async (context, args) => {
        const { spot } = await ask(context, args[0], [])
        const created = await engine().tree.mkdir(spot)
        if (created) context.record?.({ kind: 'file-write', target: targetOf(spot) })
        return { path: spot.shown, created }
      },
    },
    'files.move': {
      permission: WRITE,
      run: async (context, args) => {
        const { from, to, replace } = await pair(context, args[0])
        await engine().tree.move(from, to, replace)
        context.record?.({ kind: 'file-write', target: `${targetOf(from)} → ${targetOf(to)}` })
        return { path: to.shown }
      },
    },
    'files.copy': {
      permission: WRITE,
      run: async (context, args) => {
        // What was written into the copy was read first.
        if (!context.permissions.includes(READ)) {
          throw new Error(`files.copy also needs the permission ${READ}`)
        }
        const { from, to, replace } = await pair(context, args[0])
        await engine().tree.copy(from, to, replace)
        context.record?.({ kind: 'file-write', target: `${targetOf(from)} → ${targetOf(to)}` })
        return { path: to.shown }
      },
    },
    'files.delete': {
      permission: WRITE,
      run: async (context, args) => {
        const { spot } = await ask(context, args[0], [])
        const deleted = await engine().tree.delete(spot)
        if (deleted) context.record?.({ kind: 'file-write', target: targetOf(spot) })
        return { deleted }
      },
    },
    'files.search': {
      permission: READ,
      run: async (context, args) => {
        const { o, spot } = await ask(context, args[0], ['query', 'in', 'limit', 'cursor'], {
          whole: true,
        })
        const query = text(o, 'query', QUERY_CHARS)
        if (/[\r\n\0]/.test(query)) throw new Error('query must be one line')
        const limit = whole(o, 'limit', 1, SEARCH_MAX, SEARCH_DEFAULT)
        const cursor = optionalText(o, 'cursor', CURSOR_CHARS) ?? null
        const { tree } = engine()
        let page
        if ((oneOf(o, 'in', ['names', 'content']) ?? 'content') === 'names') {
          page = await tree.searchNames(spot, query, limit, cursor)
        } else {
          if (cursor !== null && !/^\d{1,9}$/.test(cursor)) {
            throw new Error('cursor must be the nextCursor of the answer before')
          }
          page = await tree.searchContent(spot, query, limit, Number(cursor ?? 0))
        }
        context.record?.({ kind: 'file-read', target: targetOf(spot) })
        return { matches: page.items, nextCursor: page.nextCursor, more: page.more }
      },
    },
    'files.watch': {
      permission: READ,
      run: async (context, args) => {
        const still = stops.guard(context.pluginId)
        const { spot } = await ask(context, args[0], [], { whole: true })
        const watch = await engine().watches.add(context.pluginId, spot, still)
        context.record?.({ kind: 'file-read', target: targetOf(spot) })
        return { watch }
      },
    },
    'files.unwatch': {
      permission: READ,
      run: (context, args) => {
        const o = options(args[0], ['watch'])
        return { stopped: engine().watches.remove(context.pluginId, text(o, 'watch', 100)) }
      },
    },
  }

  return {
    calls,
    async changed(pluginId, what) {
      if (what !== 'settings' || !made) return
      const { places, watches } = made
      await watches.recheck(pluginId, (key) => places.chosen(pluginId, key))
    },
    stopped: (pluginId) => {
      stops.stopped(pluginId)
      made?.watches.stopped(pluginId)
    },
    dispose: () => made?.watches.stop(),
  }
}

/** A path as the user knows it, for the plugin's page. */
function targetOf(spot: Spot): string {
  if (!spot.place) return spot.shown
  return spot.path === '' ? spot.place.title : `${spot.place.title}/${spot.path}`
}

function contentOf(o: Readonly<Args>): Buffer {
  if ((o.text === undefined) === (o.base64 === undefined)) {
    throw new Error('Give the content as text or as base64, one of the two')
  }
  if (o.text !== undefined) {
    if (typeof o.text !== 'string') throw new Error('text must be text')
    return Buffer.from(o.text, 'utf8')
  }
  if (typeof o.base64 !== 'string') throw new Error('base64 must be text')
  const bytes = Buffer.from(o.base64, 'base64')
  if (bytes.toString('base64') !== o.base64) throw new Error('base64 is not valid base64')
  return bytes
}
