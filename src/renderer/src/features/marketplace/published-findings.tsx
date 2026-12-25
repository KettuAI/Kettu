// What a scan or a review found in a version: the rule, the file and line it is in, and the line
// itself with anything secret taken out.

import { useTranslation } from 'react-i18next'
import type { VersionFinding } from '@shared/market-publish'

export function FindingsList({ findings }: { findings: readonly VersionFinding[] }) {
  const { t } = useTranslation('marketplace')
  if (findings.length === 0) return null
  return (
    <ul className="mkt-problems" data-selectable="">
      {findings.map((finding, index) => (
        <li key={index}>
          <code>
            {finding.path
              ? `${finding.path}${finding.line !== undefined ? `:${finding.line}` : ''}`
              : (finding.rule ?? t(`published.review.ruleSource.${finding.source}`))}
          </code>
          <span>{finding.reason}</span>
          {finding.excerpt && <pre className="mkt-code">{finding.excerpt}</pre>}
        </li>
      ))}
    </ul>
  )
}
