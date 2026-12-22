import { useCallback, useRef, type RefCallback, type RefObject } from 'react'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'

const TREE_GLIDE: GlideFillOptions = {
  // Rows touch, so whatever is no row is the space around the tree, where the fill fades out.
  resolve: (target) => target.closest('.ui-tvc__row'),
  ownsFill: (row) => !!row.parentElement?.matches('[aria-selected="true"]'),
}

/**
 * One hover fill for the tree in the viewer's left card, gliding between its rows. Returns the
 * scroller's ref object and the callback to pass as its `ref`, since the card mounts it in a slot.
 */
export function useTreeGlide(): [RefObject<HTMLDivElement | null>, RefCallback<HTMLDivElement>] {
  const tree = useRef<HTMLDivElement>(null)
  const attach = useCallback((element: HTMLDivElement) => {
    tree.current = element
    const detach = supportsFineHover() ? attachGlideFill(element, TREE_GLIDE) : undefined
    return () => {
      tree.current = null
      detach?.()
    }
  }, [])
  return [tree, attach]
}
