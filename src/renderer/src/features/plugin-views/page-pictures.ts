import type { PluginPageBlock } from '@shared/plugin-page'
import { PLUGIN_VIEW_LIMITS, type PluginViewContent } from '@shared/plugin-views'

function each(blocks: PluginPageBlock[], change: (block: PluginPageBlock) => PluginPageBlock) {
  return blocks.map((block): PluginPageBlock => {
    switch (block.type) {
      case 'tabs':
        return {
          ...block,
          tabs: block.tabs.map((tab) => ({ ...tab, blocks: each(tab.blocks, change) })),
        }
      case 'columns':
        return {
          ...block,
          columns: block.columns.map((column) => ({
            ...column,
            blocks: each(column.blocks, change),
          })),
        }
      case 'disclosure':
        return { ...block, blocks: each(block.blocks, change) }
      default:
        return change(block)
    }
  })
}

/** The pictures of a view's pages: a host sends each once and after that only names it. */
export class PagePictures {
  private pictures = new Map<string, string>()

  /** Those the host need not send again. */
  known(): string[] {
    return [...this.pictures.keys()].slice(0, PLUGIN_VIEW_LIMITS.known)
  }

  /** Puts the pictures this window has into a page that names them, and keeps those it shows. */
  fill(view: PluginViewContent): PluginViewContent {
    if (view.kind !== 'page') return view
    const kept = new Map<string, string>()
    const blocks = each(view.blocks, (block) => {
      if (block.type !== 'image' || !block.picture) return block
      const { hash } = block.picture
      const src = block.picture.src ?? this.pictures.get(hash)
      if (src === undefined) return { ...block, picture: null }
      kept.set(hash, src)
      return { ...block, picture: { ...block.picture, src } }
    })
    this.pictures = kept
    return { ...view, blocks }
  }
}
