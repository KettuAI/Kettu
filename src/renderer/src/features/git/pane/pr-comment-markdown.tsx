import { SafeMarkdown } from '@renderer/features/session/markdown/safe-markdown'
import { cn } from '@renderer/lib/utils'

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
  return (
    <SafeMarkdown
      markdown={markdown}
      className={cn('kg-pr-md', className)}
      linkClassName="kg-pr-md__link"
      hardBreaks={false}
      rawHtml
    />
  )
}
