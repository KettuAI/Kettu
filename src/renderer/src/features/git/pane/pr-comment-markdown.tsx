import { isValidElement, useMemo, type ComponentProps, type ReactNode } from 'react'
import type { Components, ExtraProps } from 'streamdown'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { Markdown } from '@renderer/features/session/markdown'
import { CodeFrame } from '@renderer/features/session/markdown/code-frame'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { cn } from '@renderer/lib/utils'

function isHttpUrl(url: string): boolean {
  const parsed = URL.parse(url)
  return !!parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

function codeText(children: ReactNode): string {
  if (typeof children === 'string') return children
  if (isValidElement<{ children?: ReactNode }>(children)) return codeText(children.props.children)
  if (Array.isArray(children)) return children.map(codeText).join('')
  return ''
}

function createCommentComponents(sessionId: string | null): Components {
  return {
    a(props: ComponentProps<'a'> & ExtraProps) {
      const href = typeof props.href === 'string' ? props.href : ''
      if (!isHttpUrl(href)) return <span>{props.children}</span>
      return (
        <a {...sessionLinkProps(href, sessionId)} className="kg-pr-md__link">
          {props.children}
        </a>
      )
    },
    img(props: ComponentProps<'img'> & ExtraProps) {
      const src = typeof props.src === 'string' ? props.src : ''
      const alt = typeof props.alt === 'string' ? props.alt.trim() : ''
      if (isHttpUrl(src)) {
        const label = alt || URL.parse(src)?.host || src
        return (
          <a {...sessionLinkProps(src, sessionId)} className="kg-pr-md__link">
            {label}
          </a>
        )
      }
      return alt ? <span>{alt}</span> : null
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
      return <li className={className}>{children}</li>
    },
  }
}

/**
 * Renders untrusted external PR/MR comment Markdown without executing scripts, SVG, Mermaid,
 * commands, or loading local/project files or automatic network resources.
 */
export function PrCommentMarkdown({
  markdown,
  className,
}: {
  markdown: string
  className?: string
}) {
  const sessionId = useLinkSessionId()
  const components = useMemo(() => createCommentComponents(sessionId), [sessionId])
  return (
    <ProjectPathContext value={null}>
      <SessionIdContext value={null}>
        <div className={cn('kg-pr-md select-text', className)}>
          <Markdown
            markdown={markdown}
            components={components}
            hardBreaks={false}
            className="markdown-compact"
          />
        </div>
      </SessionIdContext>
    </ProjectPathContext>
  )
}
