// HTML assembler for hosted and relay web clients: runs `servedHtml` first to preserve exact
// `data-kettu-src` offsets against the host's source HTML, then inlines or rewrites same-version
// stylesheets, scripts, ES modules, and media before injecting the VFS bootstrap shim.

import sandboxShimScript from 'virtual:kettu-sandbox-shim'
import { ARTIFACT_ENTRY, artifactFileType } from '@shared/artifact-files'
import { servedHtml, type CanvasPage } from '@shared/artifact-page'
import { NO_LINK_LOOKUPS_META, SANDBOX_VIEWER_PREFIX } from '@shared/artifact-policy'
import { VIEWER_PREFIX, viewerPage, type ArtifactTypeInfo } from '@shared/artifact-types'
import { dirOf, inlineHtml, type InlineHtmlOptions } from '@shared/inline-html'
import type { Locale } from '@shared/locale'
import type { SandboxShimConfig } from './sandbox-shim'

/** Media files larger than this stay out of inline HTML and are served via VFS blob URLs. */
export const MAX_INLINE_ASSET_BYTES = 4 * 1024 * 1024

/** Inserts the VFS bootstrap shim right after any doctype and before page-runtime. */
export function withSandboxShim(html: string, config: SandboxShimConfig): string {
  const json = JSON.stringify(config).replace(/</g, '\\u003c')
  const script =
    `<script>(()=>{${sandboxShimScript};__kettuSandboxShim.start(${json});` +
    'document.currentScript?.remove()})()</script>'
  const at = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0
  return html.slice(0, at) + NO_LINK_LOOKUPS_META + script + html.slice(at)
}

export interface AssembleHtmlOptions extends InlineHtmlOptions {
  page: CanvasPage | null
  version?: number
}

/**
 * Assembles a web page or canvas frame for the sandbox shell: runs `servedHtml` first to keep
 * exact source offsets, inlines local styles/scripts/media, and prepends the VFS bootstrap shim.
 */
export async function assembleHtml({
  html,
  path,
  page,
  version,
  files,
  readText,
  readDataUrl,
}: AssembleHtmlOptions): Promise<string> {
  // Inject page-runtime and data-kettu-src first so byte offsets match the host's original HTML.
  const served = servedHtml(html, page, {
    path,
    transport: 'port',
    ...(version !== undefined ? { version } : {}),
  })
  const assembled = await inlineHtml({ html: served, path, files, readText, readDataUrl })
  return withSandboxShim(assembled, {
    baseDir: dirOf(path),
    files: [...files],
  })
}

export interface AssembleViewerOptions {
  type: ArtifactTypeInfo
  version: number
  locale: Locale
  files: ReadonlySet<string>
  entryPath: string
  entryText: string | null
}

/**
 * Assembles the sandbox HTML for a built-in typed viewer (document or slides): static viewer
 * bundles load from same-origin `/_kettu/viewer/` while the content file is preloaded into the VFS.
 */
export function assembleViewerHtml({
  type,
  version,
  locale,
  files,
  entryPath,
  entryText,
}: AssembleViewerOptions): string | null {
  const rawPage = viewerPage(type, version, locale, '')
  if (!rawPage) return null
  // Rewrite relative `_kettu/viewer/` paths to absolute `/_kettu/viewer/` regardless of shell path.
  const page = rawPage.replaceAll(VIEWER_PREFIX, SANDBOX_VIEWER_PREFIX)
  const served = servedHtml(page, null, { path: ARTIFACT_ENTRY, transport: 'port', version })
  return withSandboxShim(served, {
    baseDir: '',
    files: [...files],
    ...(entryText !== null
      ? { preloaded: { [entryPath]: { type: artifactFileType(entryPath), text: entryText } } }
      : {}),
  })
}
