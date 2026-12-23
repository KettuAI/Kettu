// Copying cells out of the grid. The page may not write the clipboard inside its frame, so what the
// grid would write there goes to the window, which does.

import type { Univer } from '@univerjs/presets'
import { BrowserClipboardService, IClipboardInterfaceService } from '@univerjs/preset-sheets-core'

/** Gives `take` what the grid copies; the grid writes it itself when that returns false. */
export function copyOutside(univer: Univer, take: (text: string, html: string) => boolean): void {
  const clipboard = univer.__getInjector().get(IClipboardInterfaceService)
  // The injector hands out a proxy that goes on with whichever `write` was read first, so the
  // grid's own is taken from its class.
  clipboard.write = async (text, html, data) => {
    if (take(text, html)) return
    await BrowserClipboardService.prototype.write.call(clipboard, text, html, data)
  }
}
