// The files and folders on this computer that a plugin names to Kettu's own tools. A tool opens
// them for an agent, whose mode says how far it reaches; a plugin has none. So each is found first
// the way a file call of the plugin API finds it, and the tool gets what was found: a file in the
// user's projects, or anywhere with the permission for that, and never one with keys or sign-ins.

import { stat } from 'node:fs/promises'
import { isAbsolutePath } from '../paths'
import type { PlaceEngine } from './place-engine'
import { FileError, shownPath } from './place-paths'
import { within } from './places'

/** The project or the session a call works in, as its options name it; null for none. */
export type CallPlace = { project: string } | { session: string } | null

const IN_HOME = /^~(?:$|[\\/])/

export class ToolFiles {
  constructor(private readonly engine: () => PlaceEngine) {}

  /** The path of a file below the folder the call works in, with every link in it followed. */
  async inFolder(at: NonNullable<CallPlace>, file: string): Promise<string> {
    const { places, paths } = this.engine()
    const { root } = await places.required(at)
    const outside = new FileError(`${shownPath(file)} is not in the folder this call works in`)
    let path = file
    if (isAbsolutePath(file, paths.platform)) {
      const real = await paths.real(file).catch(() => null)
      if (real === null || !within(real, [root], paths.platform)) throw outside
      path = paths.p.relative(root, real)
    }
    const real = await paths.existing(await places.spot({ ...at, path }, []))
    if (!within(real, [root], paths.platform)) throw outside
    return paths.p.relative(root, real)
  }

  /** The real path of a file, by its path below the folder the call works in or on the computer. */
  async file(permissions: readonly string[], at: CallPlace, path: string): Promise<string> {
    const real = await this.find(permissions, at, path)
    if (!(await stat(real)).isFile()) throw new FileError(`${shownPath(path)} is not a file`)
    return real
  }

  /**
   * The real path of a folder on the computer that is read as a whole. One with something closed
   * to plugins further inside is refused.
   */
  async whole(permissions: readonly string[], path: string): Promise<string> {
    if (!isAbsolutePath(path, this.engine().paths.platform) && !IN_HOME.test(path)) {
      throw new FileError(`${shownPath(path)} is not an absolute path`)
    }
    const real = await this.find(permissions, null, path)
    const look = await this.engine().paths.closed.look()
    if ((await look.holds(real)) !== null) {
      throw new FileError(
        `${shownPath(path)} is not open to plugins: there are keys or sign-ins in it`,
      )
    }
    return real
  }

  private async find(permissions: readonly string[], at: CallPlace, path: string): Promise<string> {
    const { places, paths } = this.engine()
    const home = IN_HOME.test(path)
    const absolute = home || isAbsolutePath(path, paths.platform)
    // A project's own files need no more than reading them does, however the project is named.
    const named = absolute && !home ? await places.nameOf(paths.p.normalize(path)) : null
    const spot = await places.spot(named ?? { ...(absolute ? {} : at), path }, permissions, {
      whole: true,
    })
    return paths.existing(spot)
  }
}
