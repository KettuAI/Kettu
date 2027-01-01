import { isValidElement, useMemo, type ComponentProps, type ReactNode } from 'react'
import { Image01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Components, ExtraProps, StreamdownProps } from 'streamdown'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { Markdown } from '@renderer/features/session/markdown'
import { CodeFrame } from '@renderer/features/session/markdown/code-frame'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'

interface MdastNode {
  type: string
  value?: string
  children?: MdastNode[]
}

// Inline raw HTML containers whose body text should also be dropped when stripping raw HTML.
const DROP_INNER_OPEN_RE = /^<\s*(script|style|iframe|object|embed|svg|template)(?=[\s>/])[^>]*>$/i
const SELF_CLOSING_RE = /\/\s*>$/

function closeTagRe(tag: string): RegExp {
  return new RegExp(`^<\\s*/\\s*${tag}\\s*>$`, 'i')
}

/** Strips raw HTML nodes from MDAST so raw HTML tags, scripts, and media elements never render. */
function remarkStripRawHtml() {
  const visit = (node: MdastNode): void => {
    const children = node.children
    if (!Array.isArray(children) || children.length === 0) return
    const next: MdastNode[] = []
    let skipUntilClose: RegExp | null = null
    for (const child of children) {
      if (child.type === 'html') {
        const value = (child.value ?? '').trim()
        if (skipUntilClose) {
          if (skipUntilClose.test(value)) skipUntilClose = null
          continue
        }
        const match = DROP_INNER_OPEN_RE.exec(value)
        if (match && !SELF_CLOSING_RE.test(value)) {
          skipUntilClose = closeTagRe(match[1]!)
        }
        continue
      }
      if (skipUntilClose) continue
      visit(child)
      next.push(child)
    }
    node.children = next
  }
  return visit
}

const STRIP_RAW_HTML_PLUGINS: NonNullable<StreamdownProps['remarkPlugins']> = [remarkStripRawHtml]

function isHttpUrl(url: string): boolean {
  const parsed = URL.parse(url)
  return !!parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

// An image this small, with no words for it, only decorates the text: an icon or a badge.
const DECORATIVE_PX = 32

function decorative(props: ComponentProps<'img'>, alt: string): boolean {
  if (alt) return false
  const size = Math.min(Number(props.width) || Infinity, Number(props.height) || Infinity)
  return size <= DECORATIVE_PX
}

function codeText(children: ReactNode): string {
  if (typeof children === 'string') return children
  if (isValidElement<{ children?: ReactNode }>(children)) return codeText(children.props.children)
  if (Array.isArray(children)) return children.map(codeText).join('')
  return ''
}

function createSafeComponents(
  sessionId: string | null,
  imageLabel: string,
  linkClassName?: string,
): Components {
  return {
    a(props: ComponentProps<'a'> & ExtraProps) {
      const href = typeof props.href === 'string' ? props.href : ''
      if (!isHttpUrl(href)) return <span>{props.children}</span>
      return (
        <a {...sessionLinkProps(href, sessionId)} className={linkClassName} data-streamdown="link">
          {props.children}
        </a>
      )
    },
    img(props: ComponentProps<'img'> & ExtraProps) {
      const src = typeof props.src === 'string' ? props.src : ''
      const alt = typeof props.alt === 'string' ? props.alt.trim() : ''
      // No image is fetched: one that only decorates goes, any other is a quiet mark with its
      // words, which opens it in the browser when it has an address there.
      if (decorative(props, alt)) return null
      const mark = (
        <>
          <Glyph icon={Image01Icon} size={12} className="shrink-0" />
          <span className="min-w-0 truncate">{alt || imageLabel}</span>
        </>
      )
      if (isHttpUrl(src)) {
        return (
          <a
            {...sessionLinkProps(src, sessionId)}
            title={URL.parse(src)?.host ?? undefined}
            className="md-image-mark"
            data-streamdown="link"
          >
            {mark}
          </a>
        )
      }
      return alt ? <span className="md-image-mark">{mark}</span> : null
    },
    source() {
      return null
    },
    picture({ children }: ComponentProps<'picture'> & ExtraProps) {
      return <>{children}</>
    },
    code({ className, children }: ComponentProps<'code'> & ExtraProps) {
      const language = /language-(\S+)/.exec(className ?? '')?.[1] ?? ''
      return <CodeFrame code={codeText(children)} language={language} isIncomplete={false} />
    },
    inlineCode({ className, children }: ComponentProps<'code'> & ExtraProps) {
      return (
        <code className={className} data-streamdown="inline-code">
          {children}
        </code>
      )
    },
    p({ className, children }: ComponentProps<'p'> & ExtraProps) {
      return <p className={className}>{children}</p>
    },
    li({ className, children }: ComponentProps<'li'> & ExtraProps) {
      return (
        <li className={className} data-streamdown="list-item">
          {children}
        </li>
      )
    },
  }
}

/**
 * Renders untrusted Markdown without executing scripts, SVG, Mermaid, reply cards, or commands,
 * and without loading local/project files or automatic network resources such as remote images.
 */
export function SafeMarkdown({
  markdown,
  sessionId: explicitSessionId,
  className,
  linkClassName,
  hardBreaks = false,
  rawHtml = false,
  dir,
  selectable = false,
}: {
  markdown: string
  sessionId?: string | null
  className?: string
  linkClassName?: string
  hardBreaks?: boolean
  rawHtml?: boolean
  dir?: 'auto' | 'ltr' | 'rtl'
  selectable?: boolean
}) {
  const { t } = useTranslation('common')
  const sessionId = useLinkSessionId(explicitSessionId)
  const imageLabel = t('markdown.image')
  const components = useMemo(
    () => createSafeComponents(sessionId, imageLabel, linkClassName),
    [sessionId, imageLabel, linkClassName],
  )
  return (
    <ProjectPathContext value={null}>
      <SessionIdContext value={null}>
        <div
          className={cn('select-text', className)}
          dir={dir}
          data-selectable={selectable ? '' : undefined}
        >
          <Markdown
            markdown={markdown}
            components={components}
            remarkPlugins={rawHtml ? undefined : STRIP_RAW_HTML_PLUGINS}
            hardBreaks={hardBreaks}
            rawHtml={rawHtml}
            className="markdown-compact"
          />
        </div>
      </SessionIdContext>
    </ProjectPathContext>
  )
}
