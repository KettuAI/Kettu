// The document a plugin's own page is shown as: the policy, then Kettu's script, then the page.
// The client writes it rather than the host, so the script always fits the window around it.

import script from 'virtual:kettu-plugin-frame'
import { PLUGIN_FRAME_CSP } from '@shared/plugin-frame/policy'
import type { PluginFrameConfig } from '@shared/plugin-frame/protocol'
import { safeInlineJson } from '@shared/sandbox-html-inject'

/** What a page looks like before it says otherwise; any rule of its own wins. */
const BASE = [
  ':where(html){background:var(--bg-surface);color:var(--text-primary);',
  'font:calc(13px*var(--ui-scale,1))/1.5 var(--font-sans,system-ui),system-ui,sans-serif}',
  ':where(body){margin:0}',
  ':where(button,input,select,textarea){font:inherit;color:inherit}',
  ':where(code,pre,kbd){font-family:var(--font-mono,ui-monospace),monospace}',
  ':where(a){color:var(--primary-foreground)}',
].join('')

/**
 * No frame is written into the page, not even by its own HTML: one inside would come with the
 * connections that were taken from this one. A word no page needs is made one that means nothing.
 */
const noFrames = (html: string): string => html.replace(/srcdoc/gi, 'srcdoc_')

export function frameDocument(html: string, config: PluginFrameConfig): string {
  const run = `(()=>{${script};__kettuPluginFrame.start(${safeInlineJson(config)})})()`
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${PLUGIN_FRAME_CSP}">`,
    // A browser may look up the host of a link before it is clicked, which no policy covers.
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    `<script>${run};document.currentScript.remove()</script><style>${BASE}</style>`,
    noFrames(html),
  ].join('')
}
