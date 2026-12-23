// The page of a plugin's `custom` view: its HTML file with everything it uses put into it, so the
// frame that shows it needs no address at all. The files are read from the installed package each
// time, from its page folder and never through a link out of it.

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { artifactFileType } from '@shared/artifact-files'
import { inlineHtml, toDataUrl } from '@shared/inline-html'
import { PLUGIN_FRAME_FOLDER, PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'

/** A page that cannot be drawn, for a reason its author can act on. */
export class FramePageError extends Error {}

const mb = (bytes: number): string => `${bytes / 1024 / 1024} MB`

/** The files of the page folder by their path in it, and where each is. */
async function pageFiles(packageDir: string): Promise<Map<string, string>> {
  const root = await realpath(packageDir)
  const folder = await realpath(path.join(root, ...PLUGIN_FRAME_FOLDER.split('/')))
  const files = new Map<string, string>()
  if (!folder.startsWith(root + path.sep)) return files
  let bytes = 0
  // A link is neither a file nor a folder here, so none is followed.
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    bytes += (await stat(file)).size
    files.set(path.relative(folder, file).split(path.sep).join('/'), file)
  }
  if (bytes > PLUGIN_FRAME_LIMITS.files) {
    throw new FramePageError(
      `The files in ${PLUGIN_FRAME_FOLDER} are larger than ${mb(PLUGIN_FRAME_LIMITS.files)} together`,
    )
  }
  return files
}

/** `entry` is the view's, as its manifest names it. */
export async function framePage(packageDir: string, entry: string): Promise<string> {
  const files = await pageFiles(packageDir).catch((error: unknown) => {
    if (error instanceof FramePageError) throw error
    return new Map<string, string>()
  })
  const page = entry.slice(`./${PLUGIN_FRAME_FOLDER}`.length)
  let room = PLUGIN_FRAME_LIMITS.html
  // Counted as it is read: a small file named a thousand times makes a page no window can hold.
  const read = async (name: string): Promise<Buffer | null> => {
    const file = files.get(name)
    const data = file === undefined ? null : await readFile(file).catch(() => null)
    room -= data?.length ?? 0
    if (room < 0) {
      throw new FramePageError(
        `${entry} and what it uses are larger than ${mb(PLUGIN_FRAME_LIMITS.html)} together`,
      )
    }
    return data
  }
  const readText = async (name: string): Promise<string | null> =>
    (await read(name))?.toString('utf8') ?? null
  const html = await readText(page)
  if (html === null) throw new FramePageError(`${entry} is not in the package`)
  const whole = await inlineHtml({
    html,
    path: page,
    files: new Set(files.keys()),
    readText,
    readDataUrl: async (name) => {
      const data = await read(name)
      return data && toDataUrl(data, artifactFileType(name))
    },
  })
  if (Buffer.byteLength(whole) > PLUGIN_FRAME_LIMITS.html) {
    throw new FramePageError(
      `${entry} with what it uses in it is larger than ${mb(PLUGIN_FRAME_LIMITS.html)}`,
    )
  }
  return whole
}
