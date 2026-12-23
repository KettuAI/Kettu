// The pictures of a plugin's page. A window loads none by itself: the host reads each from the
// plugin's package, from what the script gave or from an address the plugin may reach, as it does
// for link cards, checks that it is a picture of a size a window can draw and hands it over as
// data. A page that is read every few seconds sends each picture once, since a window says which
// it has.

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { PluginImageBlock } from '@shared/plugin-page'
import { validateDataImageUrl, validateImageBytes, type CardImageAuth } from './card-images'
import type { PageImageSource } from './page-data'

/** The largest picture of a package or an address. */
export const PAGE_IMAGE_MAX_BYTES = 512 * 1024
/** The largest one a script gives as data, which crosses with the rest of its answer. */
export const PAGE_DATA_IMAGE_MAX_BYTES = 256 * 1024
/** The most characters of new pictures one answer carries; those past it are left out. */
export const PAGE_IMAGES_CHARS = 6 * 1024 * 1024
/** The most pixels of a page's pictures together: a small file can hold a picture of any size. */
export const PAGE_IMAGES_PIXELS = 48_000_000
const KEPT = 100

interface Picture {
  src: string
  hash: string
  width: number
  height: number
}

export interface PageImagesDeps {
  /** The folder of the installed version of a plugin; null for one that is not installed. */
  packageDir(pluginId: string): string | null
  /** Fetches a picture as for a link card: only from an address the plugin has permission for. */
  fetch(
    url: string,
    auth: CardImageAuth,
  ): Promise<{ dataUrl: string; width: number; height: number } | null>
  permissions(pluginId: string): readonly string[]
  customOrigins(pluginId: string): readonly string[]
}

export class PageImages {
  /** By the file, its size and when it changed; what the picture is does not change with a read. */
  private readonly files = new Map<string, Picture | null>()

  constructor(private readonly deps: PageImagesDeps) {}

  /** Puts each block's picture into it. `known` are the hashes of those the window has. */
  async fill(
    pluginId: string,
    images: readonly { block: PluginImageBlock; source: PageImageSource }[],
    known: readonly string[] = [],
    leftOut?: (what: string) => void,
  ): Promise<void> {
    const pictures = await Promise.all(images.map(({ source }) => this.read(pluginId, source)))
    const sent = new Set(known)
    let room = PAGE_IMAGES_CHARS
    let pixels = PAGE_IMAGES_PIXELS
    for (const [i, { block, source }] of images.entries()) {
      const picture = pictures[i]
      if (!picture) {
        leftOut?.(`the picture ${described(source)} is missing, too large or no PNG, JPEG or WebP`)
        continue
      }
      const { hash, src, width, height } = picture
      const fresh = !sent.has(hash)
      pixels -= width * height
      if ((fresh && src.length > room) || pixels < 0) {
        leftOut?.(`the picture ${described(source)}: the page's pictures are too large together`)
        continue
      }
      if (fresh) room -= src.length
      sent.add(hash)
      block.picture = { hash, width, height, ...(fresh ? { src } : {}) }
    }
  }

  private async read(pluginId: string, source: PageImageSource): Promise<Picture | null> {
    if (source.from === 'package') return this.file(pluginId, source.path)
    if (source.from === 'data') {
      return made(validateDataImageUrl(source.url, PAGE_DATA_IMAGE_MAX_BYTES))
    }
    return made(
      await this.deps.fetch(source.url, {
        kind: 'plugin',
        pluginId,
        permissions: this.deps.permissions(pluginId),
        customOrigins: this.deps.customOrigins(pluginId),
      }),
    )
  }

  private async file(pluginId: string, name: string): Promise<Picture | null> {
    const dir = this.deps.packageDir(pluginId)
    if (dir === null) return null
    try {
      // A package holds no links, but its folder is on the user's disk, so the file is looked up.
      const root = await realpath(dir)
      const file = await realpath(path.join(root, ...name.split('/')))
      if (!file.startsWith(root + path.sep)) return null
      const info = await stat(file)
      if (!info.isFile() || info.size > PAGE_IMAGE_MAX_BYTES) return null
      const key = `${file}\n${info.size}\n${info.mtimeMs}`
      const kept = this.files.get(key)
      if (kept !== undefined) return kept
      const picture = made(validateImageBytes(await readFile(file), PAGE_IMAGE_MAX_BYTES))
      this.files.set(key, picture)
      if (this.files.size > KEPT) this.files.delete(this.files.keys().next().value!)
      return picture
    } catch {
      return null
    }
  }
}

function made(image: { dataUrl: string; width: number; height: number } | null): Picture | null {
  if (!image) return null
  const { dataUrl, width, height } = image
  const hash = createHash('sha256').update(dataUrl).digest('hex').slice(0, 32)
  return { src: dataUrl, hash, width, height }
}

/** A source as the plugin's log names it: an address without its query, which may hold a key. */
function described(source: PageImageSource): string {
  if (source.from === 'package') return source.path
  if (source.from === 'data') return 'given as data'
  const url = URL.parse(source.url)
  return url ? `${url.origin}${url.pathname}`.slice(0, 200) : 'at an address'
}
