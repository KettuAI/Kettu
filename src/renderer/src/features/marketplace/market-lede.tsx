// What a thing is, in its maker's words, at the top of its page. Most say it in a line; a skill's
// words are for the agent and can run long, so those fold after a few lines.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

export function Lede({ children }: { children: ReactNode }) {
  const { t } = useTranslation('marketplace')
  const said = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const node = said.current
    if (!node || open) return
    const read = () => setLong(node.scrollHeight > node.clientHeight + 1)
    read()
    const watch = new ResizeObserver(read)
    watch.observe(node)
    return () => watch.disconnect()
  }, [children, open])
  return (
    <div className="mkt-lede">
      <p ref={said} data-open={open || undefined}>
        {children}
      </p>
      {long && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? 'market.item.less' : 'market.item.more')}
        </button>
      )}
    </div>
  )
}
