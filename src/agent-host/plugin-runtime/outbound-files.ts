// The files Kettu hands a plugin with a message to send. The plugin gets a handle for each, which
// `network.upload` reads for that plugin alone, as often as it needs, until the hook they came with
// is done. The bytes stay on the agent host, apart from what the plugin downloads itself.

import { randomBytes } from 'node:crypto'
import type { ChannelFileKind } from '@shared/bot-reply-files'

export interface OutboundFile {
  name: string
  mimeType: string
  kind: ChannelFileKind
  bytes: Uint8Array
}

/** A file as the plugin's script sees it. */
export interface OutboundFileRef {
  handle: string
  name: string
  size: number
  mimeType: string
  kind: ChannelFileKind
}

export class OutboundFiles {
  private readonly lent = new Map<string, { pluginId: string; file: OutboundFile }>()

  /**
   * Runs `use` with a handle for each file, and takes the handles back once it settles, as it also
   * does when the plugin runs out of time, crashes or is unloaded.
   */
  async lend<T>(
    pluginId: string,
    files: readonly OutboundFile[],
    use: (refs: OutboundFileRef[]) => Promise<T>,
  ): Promise<T> {
    const refs = files.map((file): OutboundFileRef => {
      const handle = `pf_${randomBytes(24).toString('base64url')}`
      this.lent.set(handle, { pluginId, file })
      return {
        handle,
        name: file.name,
        size: file.bytes.byteLength,
        mimeType: file.mimeType,
        kind: file.kind,
      }
    })
    try {
      return await use(refs)
    } finally {
      for (const ref of refs) this.lent.delete(ref.handle)
    }
  }

  /** The file behind a handle; null for one not lent to this plugin or taken back. */
  read(pluginId: string, handle: unknown): OutboundFile | null {
    const held = typeof handle === 'string' ? this.lent.get(handle) : undefined
    return held?.pluginId === pluginId ? held.file : null
  }
}
