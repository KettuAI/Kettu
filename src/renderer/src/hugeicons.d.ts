// The icon package types only its index. Its per-icon modules let a page that loads apart from the
// window, such as the menu bar panel, carry only the icons it draws instead of every icon the
// window uses.
declare module '@hugeicons/core-free-icons/*' {
  import type { IconSvgElement } from '@hugeicons/react'

  const icon: IconSvgElement
  export default icon
}

declare module 'virtual:kettu-icon-set' {
  import type { IconSvgElement } from '@hugeicons/react'

  /** Every icon by its export name, such as `Timer02Icon`. */
  const icons: Readonly<Record<string, IconSvgElement>>
  export default icons
}
