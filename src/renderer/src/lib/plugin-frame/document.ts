// The document a plugin's own page is shown as: the policy, then Kettu's script, then the page.
// A card of an agent's reply is shown the same way in a browser.
// The client writes it rather than the host, so the script always fits the window around it.

import script from 'virtual:kettu-plugin-frame'
import { NO_LINK_LOOKUPS_META } from '@shared/artifact-policy'
import { PLUGIN_FRAME_CSP } from '@shared/plugin-frame/policy'
import type { PluginFrameConfig } from '@shared/plugin-frame/protocol'
import { safeInlineJson } from '@shared/sandbox-html-inject'
import { withoutFrames } from './no-frames'

/** What a page looks like before it says otherwise; any rule of its own wins. */
const BASE = [
  ':where(html){background:var(--bg-surface);color:var(--text-primary);',
  'font:calc(13px*var(--ui-scale,1))/1.5 var(--font-sans,system-ui),system-ui,sans-serif}',
  ':where(body){margin:0}',
  ':where(button,input,select,textarea){font:inherit;color:inherit}',
  ':where(code,pre,kbd){font-family:var(--font-mono,ui-monospace),monospace}',
  ':where(a){color:var(--primary-foreground)}',
].join('')

/** No frame is written into the page, not even by its own HTML, and no document for one. */
const noFrames = (html: string): string => withoutFrames(html).replace(/srcdoc/gi, 'srcdoc_')

export function frameDocument(html: string, config: PluginFrameConfig, base = BASE): string {
  const run = `(()=>{${script};__kettuPluginFrame.start(${safeInlineJson(config)})})()`
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${PLUGIN_FRAME_CSP}">`,
    // A browser may look up the host of a link before it is clicked, which no policy covers.
    NO_LINK_LOOKUPS_META,
    `<script>${run};document.currentScript.remove()</script><style>${base}</style>`,
    noFrames(html),
  ].join('')
}
