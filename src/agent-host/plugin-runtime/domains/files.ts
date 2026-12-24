// Files in the projects, and anywhere on the computer with the wider permission.

import type { PluginHostParts } from '../../host/plugin-domains'
import { files as checks, type Args } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { PlaceFiles } from '../place-files'
import { PlaceTree } from '../place-tree'
import { PlaceWatches, type PlaceWatchesDeps } from '../place-watch'
import type { Spot } from '../places'
import { PluginStops } from '../stops'

const READ = 'files.read'
const WRITE = 'files.write'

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

  /** The path that the options of a call name; `whole` lets it be the place's own folder. */
  const spotOf = (
    { pluginId, permissions }: PluginCallContext,
    { o }: { o: Readonly<Args> },
    { whole = false } = {},
  ): Promise<Spot> => engine().places.spot(o, permissions, { whole, pluginId })

  /** The two paths of a move or a copy. */
  const pair = async (
    context: PluginCallContext,
    value: unknown,
  ): Promise<{ from: Spot; to: Spot; replace: boolean }> => {
    const { from, to, replace } = checks.pair(value)
    return {
      from: await spotOf(context, { o: from }),
      to: await spotOf(context, { o: to }),
      replace,
    }
  }

  const calls: Record<string, PluginApiCall> = {
    'files.stat': {
      permission: READ,
      run: async (context, args) => {
        const spot = await spotOf(context, checks.at(args[0]), { whole: true })
        return engine().tree.stat(spot)
      },
    },
    'files.list': {
      permission: READ,
      run: async (context, args) => {
        const asked = checks.list(args[0])
        const { limit, cursor, recursive } = asked
        const spot = await spotOf(context, asked, { whole: true })
        const { tree } = engine()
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
        const asked = checks.read(args[0])
        const spot = await spotOf(context, asked)
        const part = await engine().files.read(spot, asked)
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
        const asked = checks.write(args[0])
        const { bytes, mode, version } = asked
        const spot = await spotOf(context, asked)
        const written = await engine().files.write(spot, bytes, mode, version)
        context.record?.({ kind: 'file-write', target: targetOf(spot), sent: bytes.length })
        return written
      },
    },
    'files.mkdir': {
      permission: WRITE,
      run: async (context, args) => {
        const spot = await spotOf(context, checks.at(args[0]))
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
        const spot = await spotOf(context, checks.at(args[0]))
        const deleted = await engine().tree.delete(spot)
        if (deleted) context.record?.({ kind: 'file-write', target: targetOf(spot) })
        return { deleted }
      },
    },
    'files.search': {
      permission: READ,
      run: async (context, args) => {
        const asked = checks.search(args[0])
        const { query, limit, cursor, names, from } = asked
        const spot = await spotOf(context, asked, { whole: true })
        const { tree } = engine()
        const page = names
          ? await tree.searchNames(spot, query, limit, cursor)
          : await tree.searchContent(spot, query, limit, from)
        context.record?.({ kind: 'file-read', target: targetOf(spot) })
        return { matches: page.items, nextCursor: page.nextCursor, more: page.more }
      },
    },
    'files.watch': {
      permission: READ,
      run: async (context, args) => {
        const still = stops.guard(context.pluginId)
        const spot = await spotOf(context, checks.at(args[0]), { whole: true })
        const watch = await engine().watches.add(context.pluginId, spot, still)
        context.record?.({ kind: 'file-read', target: targetOf(spot) })
        return { watch }
      },
    },
    'files.unwatch': {
      permission: READ,
      run: (context, args) => {
        const { watch } = checks.unwatch(args[0])
        return { stopped: engine().watches.remove(context.pluginId, watch) }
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
