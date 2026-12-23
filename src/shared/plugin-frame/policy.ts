// What a plugin's own page may do in its frame. It is drawn from one document with everything it
// uses inside, so it is allowed no address at all: whatever it shows of the outside comes from the
// plugin's script, under the script's permissions.

/** No address of any kind, no frame or worker of its own, and no code made from text. */
export const PLUGIN_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' data:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "worker-src 'none'",
  "child-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  // Text that becomes markup or code passes through the frame's own policy, which lets no frame
  // be written into the page. `frame-src` alone leaves an empty one, whose window has all that was
  // taken from this one.
  "require-trusted-types-for 'script'",
  'trusted-types default',
].join('; ')

/** The sandbox of the frame: scripts and nothing else, on an origin of its own. */
export const PLUGIN_FRAME_SANDBOX = 'allow-scripts'

/** The response's own policy, where the frame's document is an answer of Kettu's. */
export const PLUGIN_FRAME_HEADER_CSP = `sandbox ${PLUGIN_FRAME_SANDBOX}; ${PLUGIN_FRAME_CSP}`

/** Every connection of the document refused by the browser, WebRTC and those of frames inside too. */
export const NO_CONNECTIONS = { 'Connection-Allowlist': '()' } as const

/** The iframe's `allow`: no feature, and no taking the focus without a click. */
export const PLUGIN_FRAME_ALLOW = "focus-without-user-activation 'none'"

/** Where in a package its own pages and everything they use lie. */
export const PLUGIN_FRAME_FOLDER = 'sh.kettu/ui/'

/** The document a client writes around the page: its own script and the theme besides the page. */
export const PLUGIN_FRAME_DOCUMENT_BYTES = 9 * 1024 * 1024

export const PLUGIN_FRAME_LIMITS = {
  /** The files of the folder together, in bytes. */
  files: 5 * 1024 * 1024,
  /** The page with everything it uses in it, in UTF-8 bytes. */
  html: 8 * 1024 * 1024,
  /** One message either way, as JSON in characters: what may cross to a script at all. */
  message: 1024 * 1024 - 4096,
  /** Messages a frame may send in a second, and at once. */
  perSecond: 50,
  burst: 200,
  /** Characters of messages in a second, either way. */
  charsPerSecond: 4 * 1024 * 1024,
  logChars: 1_000,
} as const
