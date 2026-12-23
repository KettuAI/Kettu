// The files of the Kettu plugin API: what `network.download` keeps for a plugin, what a Bot's
// message to a channel carries, and what `network.upload` sends. `index.d.ts` exports them all.

export interface DownloadInit {
  /** Kettu sets Host and the other connection headers itself. */
  headers?: Record<string, string>
  /** Request timeout in milliseconds (1,000 to 60,000; default 60,000). */
  timeoutMs?: number
  /** As in `FetchInit`: `follow` by default with `network:*`, else `manual`. */
  redirect?: 'follow' | 'manual'
}

/**
 * A downloaded body that Kettu holds on the host for this plugin. Its handle works once, for this
 * plugin alone, for 5 minutes, or until the plugin's script is unloaded.
 */
export interface DownloadedFile {
  handle: string
  /** In bytes. */
  size: number
}

export interface DownloadResponse {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  /** The body, for a 2xx status with one; null otherwise. */
  file: DownloadedFile | null
  /** For a status that is not 2xx, the start of the body as text (at most 4 KB); else empty. */
  body: string
}

/**
 * A file sent with a channel message: one `network.download` fetched, by its handle, or a small
 * one as base64, which counts against the 1 MB of JSON one call may carry.
 */
export type BotInboundFile = { name: string; handle: string } | { name: string; base64: string }

/**
 * A file or image a Bot sends with its message to a channel that declares `outboundFiles`. Kettu
 * holds its bytes, and `network.upload` sends them by the handle.
 */
export interface BotOutboundFile {
  /**
   * Works for this plugin alone, as often as needed, until the listener of the event it came with
   * settles or runs out of time. So await every upload before the listener returns.
   */
  handle: string
  name: string
  /** In bytes, at most 10 MB. */
  size: number
  mimeType: string
  /** `image` for PNG, JPEG, GIF and WebP, which chat apps show in place. */
  kind: 'image' | 'file'
}

export interface UploadInput {
  /** Any address `network.fetch` could reach. */
  url: string
  /** `POST` when left out. */
  method?: 'POST' | 'PUT'
  /** Kettu sets the connection headers itself, and a form's Content-Type. */
  headers?: Record<string, string>
  /** Request timeout in milliseconds (1,000 to 60,000; default 60,000). */
  timeoutMs?: number
  file: {
    /** Of a `BotOutboundFile`. */
    handle: string
    /**
     * The form field the file goes in: the request is then `multipart/form-data`. Without it, the
     * file's bytes are the whole body.
     */
    field?: string
    /** The file name a form gives; the file's own when left out. */
    name?: string
    /** The file's own type when left out. */
    contentType?: string
  }
  /** Text parts of the form, before the file; only with `file.field`. At most 50, 256 KB in all. */
  fields?: Record<string, string>
}
