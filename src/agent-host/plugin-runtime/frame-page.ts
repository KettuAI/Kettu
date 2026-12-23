// The page of a plugin's `custom` view: its HTML file with everything it uses put into it, so the
// frame that shows it needs no address at all. The files are read from the installed package each
// time, from its page folder and never through a link out of it.

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { artifactFileType } from '@shared/artifact-files'
import { inlineHtml, InlineLimitError, toDataUrl } from '@shared/inline-html'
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

/** What `read` gives for a name, which it is asked for once. */
function once<T>(read: (name: string) => Promise<T>): (name: string) => Promise<T> {
  const known = new Map<string, Promise<T>>()
  return (name) => {
    const value = known.get(name) ?? read(name)
    known.set(name, value)
    return value
  }
}

/** `entry` is the view's, as its manifest names it; the page is at most `limit` bytes. */
export async function framePage(
  packageDir: string,
  entry: string,
  limit: number = PLUGIN_FRAME_LIMITS.html,
): Promise<string> {
  const files = await pageFiles(packageDir).catch((error: unknown) => {
    if (error instanceof FramePageError) throw error
    return new Map<string, string>()
  })
  const page = entry.slice(`./${PLUGIN_FRAME_FOLDER}`.length)
  const read = async (name: string): Promise<Buffer | null> => {
    const file = files.get(name)
    return file === undefined ? null : readFile(file).catch(() => null)
  }
  const readText = once(async (name) => (await read(name))?.toString('utf8') ?? null)
  const readDataUrl = once(async (name) => {
    const data = await read(name)
    return data && toDataUrl(data, artifactFileType(name))
  })
  const html = await readText(page)
  if (html === null) throw new FramePageError(`${entry} is not in the package`)
  const tooLarge = (): FramePageError =>
    new FramePageError(
      `${entry} with everything it uses put into it is larger than ${mb(limit)}, or uses the same files too many times`,
    )
  // No character takes less than a byte, so a page with too many of them is too large.
  const whole = await inlineHtml({
    html,
    path: page,
    files: new Set(files.keys()),
    readText,
    readDataUrl,
    maxChars: limit,
  }).catch((error: unknown) => {
    throw error instanceof InlineLimitError ? tooLarge() : error
  })
  if (Buffer.byteLength(whole) > limit) throw tooLarge()
  return whole
}
