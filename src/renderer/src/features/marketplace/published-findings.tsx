import { useTranslation } from 'react-i18next'
import type { VersionFinding } from '@shared/market-publish'

/** 展示风控命中规则、具体文件与行号及脱敏片段。 */
export function FindingsList({
  findings,
  compact = false,
}: {
  findings: readonly VersionFinding[]
  compact?: boolean
}) {
  const { t } = useTranslation('marketplace')
  if (findings.length === 0) return null
  return (
    <ul className="mx-findings" data-compact={compact ? '' : undefined} data-selectable="">
      {findings.map((finding, index) => (
        <li key={index} className="mx-finding">
          <div className="mx-finding__meta">
            <span className="mx-finding__rule">
              {finding.rule ?? t(`published.review.ruleSource.${finding.source}`)}
            </span>
            {finding.path && (
              <span className="mx-mono mx-finding__path">
                {finding.path}
                {finding.line !== undefined ? `:${finding.line}` : ''}
              </span>
            )}
          </div>
          <span className="mx-finding__reason">{finding.reason}</span>
          {finding.excerpt && <code className="mx-finding__excerpt">{finding.excerpt}</code>}
        </li>
      ))}
    </ul>
  )
}
