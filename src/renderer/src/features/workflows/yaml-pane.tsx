// Lossless YAML source editor pane for WorkflowEditorPage (used in both `yaml` and `split` modes).

import { CodeIcon, Copy01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { WorkflowProblem } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'

export interface YamlPaneProps {
  yamlText: string
  syntaxError: string | null
  localProblems: WorkflowProblem[]
  serverProblems: WorkflowProblem[]
  localesCount: number
  hasComments: boolean
  onChange: (next: string) => void
  onCopy: () => void
}

export function YamlPane({
  yamlText,
  syntaxError,
  localProblems,
  serverProblems,
  localesCount,
  hasComments,
  onChange,
  onCopy,
}: YamlPaneProps) {
  const { t } = useTranslation('tasks')
  const issues =
    syntaxError !== null
      ? [{ at: 'yaml', message: syntaxError }]
      : [...localProblems, ...serverProblems]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-(--bg-code-block)">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-subtle) bg-subtle px-3.5 py-2 text-small text-secondary">
        <span className="inline-flex items-center gap-1.5">
          <Glyph icon={CodeIcon} size={13} />
          <span>{t('editor.yamlSyncHint')}</span>
          {localesCount > 0 && (
            <span className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-secondary shadow-(--thread-card-shadow)">
              {t('editor.preservedLocales', { count: localesCount })}
            </span>
          )}
          {hasComments && (
            <span className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-secondary shadow-(--thread-card-shadow)">
              {t('editor.preservedComments')}
            </span>
          )}
        </span>
        <Button size="xs" variant="outline" onClick={onCopy}>
          <Glyph icon={Copy01Icon} size={12} />
          <span>{t('editor.copyYaml')}</span>
        </Button>
      </div>

      <textarea
        value={yamlText}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-code leading-relaxed text-primary outline-none"
      />

      {issues.length > 0 && (
        <div className="max-h-28 overflow-y-auto border-t border-(--border-subtle) bg-(--danger-tint) px-3.5 py-2 text-small text-danger">
          <ul className="flex flex-col gap-0.5">
            {issues.slice(0, 6).map((issue, idx) => (
              <li key={idx}>
                {issue.at && <code className="mr-1.5 font-mono opacity-80">{issue.at}</code>}
                <span>{issue.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
