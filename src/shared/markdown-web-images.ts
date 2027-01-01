// Marks the pictures of a reply that lie on the web and have a line to themselves, which the reply
// draws as a box to load them from. One among words stays the link it was, so a badge does not
// push a sentence apart.

import { remoteImageUrl } from './remote-images'

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/** What marks such an image, as the component gets it and as the parsed node has it. */
export const WEB_IMAGE_ATTR = 'data-web-image'
const MARK = 'dataWebImage'

/** What holds lines of its own. A heading's or a link's picture is part of its text. */
const HOLDERS = new Set([
  'p',
  'li',
  'td',
  'th',
  'div',
  'figure',
  'center',
  'details',
  'section',
  'blockquote',
])

/** Elements that end the line before them. */
const BLOCKS = new Set(['br', 'hr', 'p', 'div', 'ul', 'ol', 'table', 'pre', 'blockquote'])

const BADGE_HOST = /^(?:img\.shields\.io|(?:flat\.)?badgen\.net|badge\.fury\.io|badges\.[^/]+)$/
const BADGE_PATH = /\/badges?(?:[/.]|$)/i

/** Whether an image element is one Kettu can load from the web. */
function isWebPicture(node: HastNode): boolean {
  if (node.tagName !== 'img') return false
  const url = remoteImageUrl(node.properties?.src)
  return url !== null && !BADGE_HOST.test(url.hostname) && !BADGE_PATH.test(url.pathname)
}

function markLines(holder: HastNode): void {
  let line: HastNode[] = []
  let words = false
  const end = () => {
    if (!words) for (const image of line) image.properties = { ...image.properties, [MARK]: '' }
    line = []
    words = false
  }
  for (const child of holder.children ?? []) {
    if (child.type === 'text') {
      const parts = (child.value ?? '').split('\n')
      parts.forEach((part, index) => {
        if (index > 0) end()
        if (part.trim()) words = true
      })
    } else if (child.type === 'element') {
      if (BLOCKS.has(child.tagName ?? '')) end()
      else if (isWebPicture(child)) line.push(child)
      else words = true
    }
  }
  end()
}

export function rehypeWebImages() {
  const visit = (node: HastNode): void => {
    if (node.type === 'root' || HOLDERS.has(node.tagName ?? '')) markLines(node)
    node.children?.forEach(visit)
  }
  return visit
}

/** Whether a parsed image has the mark. */
export function isWebImage(node: HastNode): boolean {
  return node.properties?.[MARK] !== undefined
}
