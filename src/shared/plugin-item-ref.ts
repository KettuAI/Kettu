import type { Locale } from './locale'

/**
 * An item a plugin's mention source offered that the user chose: the plugin adds its content to the
 * message when it is sent, in the language of the app that sent it.
 */
export interface PluginItemRef {
  kind: 'plugin'
  pluginId: string
  source: string
  item: string
  /** What the text names it by after the `@`. */
  word: string
  name: string
  /** The app's language; left out by one that does not say. */
  locale?: Locale
}
