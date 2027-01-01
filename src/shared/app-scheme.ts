/** The scheme the main window's page loads over in a built app, and the one host it has. */
export const APP_SCHEME = 'kettu-app'
export const APP_HOST = 'app'

/**
 * Where the built page's scripts say they are from. Chromium tells which script held up a frame
 * only when the script has a web address. It is a name alone: nothing is ever loaded from it, and
 * `.invalid` is reserved for hosts that do not exist.
 */
export const SCRIPT_ORIGIN = 'https://kettu.invalid'

/** A script's file name, with no folder and nothing after it. */
export const SCRIPT_FILE = /^[\w.-]{1,100}\.[cm]?[jt]sx?$/

/** The file name of one of the page's own scripts, or null for any other address. */
export function ownScriptFile(url: string, pageUrl: string): string | null {
  const script = URL.parse(url)
  if (!script) return null
  if (script.origin !== SCRIPT_ORIGIN) {
    const base = URL.parse('.', pageUrl)
    if (script.protocol !== base?.protocol || script.host !== base.host) return null
    if (!script.pathname.startsWith(base.pathname)) return null
  }
  const name = script.pathname.split('/').pop() ?? ''
  return SCRIPT_FILE.test(name) ? name : null
}
