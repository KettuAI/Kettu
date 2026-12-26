import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { branchTemplateProblem, fillBranchTemplate, unknownPlaceholder } from '@shared/branch-name'
import { DEFAULT_BRANCH_TEMPLATE, DEFAULT_SETUP_MINUTES, SETUP_MINUTES } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Switch } from '@renderer/components/ui/switch'
import { Textarea } from '@renderer/components/ui/textarea'
import { Lead, Notice, Page, Setting } from './parts'
import { useTextSetting } from './use-text-setting'
import type { WorktreeSettingsState } from './use-worktree-settings'

const PLACEHOLDERS = ['slug', 'type', 'issue'] as const
/** What a branch of the example task is named after. */
const EXAMPLE = { slug: 'checkout-total', type: 'fix', issue: '142' }

/** The paths of the copy field, one a line. */
const pathsOf = (text: string): string[] => [
  ...new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  ),
]

export function WorktreesPage({
  state,
  allowed,
}: {
  state: WorktreeSettingsState
  allowed: boolean
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const { settings, failure, retry } = state
  return (
    <Page title={t('projectSettings.pages.worktrees')}>
      <Lead>{t('projectSettings.worktrees.lead')}</Lead>
      {failure === 'unsupported' ? (
        <Notice tone="plain" title={t('projectSettings.worktrees.unsupported')} />
      ) : failure ? (
        <Notice
          tone="danger"
          title={t('projectSettings.worktrees.unread')}
          action={
            <Button type="button" variant="outline" size="md" onClick={retry}>
              {t('common:actions.retry')}
            </Button>
          }
        >
          {failure.message}
        </Notice>
      ) : settings === null ? (
        <div className="kettu-ps__card flex flex-col gap-3 p-3.5" aria-busy>
          {[1, 2, 3].map((row) => (
            <Skeleton key={row} className="h-8 w-full rounded-lg" />
          ))}
        </div>
      ) : (
        <>
          {!allowed && <Notice tone="plain" title={t('projectSettings.worktrees.forbidden')} />}
          <Fields state={{ ...state, settings }} disabled={!allowed} />
        </>
      )}
    </Page>
  )
}

function Fields({
  state: { settings, errors, save, choose },
  disabled,
}: {
  state: WorktreeSettingsState & { settings: NonNullable<WorktreeSettingsState['settings']> }
  disabled: boolean
}) {
  const { t } = useTranslation('sidebar')
  const id = useId()
  const branchInput = useRef<HTMLInputElement>(null)
  const branch = useTextSetting({
    saved: settings.branchTemplate,
    save: (next) => save({ branchTemplate: next.trim() || DEFAULT_BRANCH_TEMPLATE }),
    check: (next) => {
      const template = next.trim()
      if (template === '') return null
      const unknown = unknownPlaceholder(template)
      if (unknown !== null) {
        return t('projectSettings.worktrees.unknownPart', { part: unknown })
      }
      return branchTemplateProblem(template) === null
        ? null
        : t('projectSettings.worktrees.badBranch')
    },
  })
  const copy = useTextSetting({
    saved: settings.copy.join('\n'),
    save: (next) => save({ copy: pathsOf(next) }),
    multiline: true,
  })
  const setup = useTextSetting({
    saved: settings.setup ?? '',
    save: (next) => save({ setup: next.trim() || null }),
    multiline: true,
  })
  const template = branch.value.trim() || DEFAULT_BRANCH_TEMPLATE
  const example =
    branchTemplateProblem(template) === null ? fillBranchTemplate(template, EXAMPLE) : null

  /** Puts a placeholder where the caret is, or at the end of a field not yet used. */
  const insert = (part: string) => {
    const input = branchInput.current
    if (!input) return
    const active = document.activeElement === input
    const start = active ? (input.selectionStart ?? input.value.length) : input.value.length
    const end = active ? (input.selectionEnd ?? start) : start
    branch.onChange(`${input.value.slice(0, start)}{${part}}${input.value.slice(end)}`)
    const caret = start + part.length + 2
    requestAnimationFrame(() => {
      input.focus()
      input.setSelectionRange(caret, caret)
    })
  }

  return (
    <>
      <div className="kettu-ps__card">
        <Setting
          stacked
          label={t('projectSettings.worktrees.branch')}
          labelFor={`${id}-branch`}
          hint={example && t('projectSettings.worktrees.example', { branch: example })}
          hintId={`${id}-branch-hint`}
          error={branch.error}
        >
          <Input
            ref={branchInput}
            id={`${id}-branch`}
            value={branch.value}
            disabled={disabled}
            placeholder={DEFAULT_BRANCH_TEMPLATE}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={branch.error !== null || undefined}
            aria-describedby={`${id}-branch-hint`}
            className="h-8 font-mono text-code"
            onChange={(event) => branch.onChange(event.target.value)}
            onBlur={branch.commit}
            onKeyDown={branch.onKeyDown}
          />
          <div className="kettu-ps__parts">
            {PLACEHOLDERS.map((part) => (
              <button
                key={part}
                type="button"
                disabled={disabled}
                className="focus-ring"
                // The field keeps the focus, so choosing a part is not leaving it.
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => insert(part)}
              >
                <code>{`{${part}}`}</code>
                {t(`projectSettings.worktrees.parts.${part}`)}
              </button>
            ))}
          </div>
        </Setting>
      </div>
      <div className="kettu-ps__card">
        <Setting
          stacked
          label={t('projectSettings.worktrees.copy')}
          labelFor={`${id}-copy`}
          hint={t('projectSettings.worktrees.copyHint')}
          hintId={`${id}-copy-hint`}
          error={copy.error}
        >
          <Textarea
            id={`${id}-copy`}
            value={copy.value}
            rows={2}
            disabled={disabled}
            placeholder=".env"
            spellCheck={false}
            aria-invalid={copy.error !== null || undefined}
            aria-describedby={`${id}-copy-hint`}
            className="max-h-40 min-h-13 resize-none font-mono text-code leading-[1.55]"
            onChange={(event) => copy.onChange(event.target.value)}
            onBlur={copy.commit}
            onKeyDown={copy.onKeyDown}
          />
        </Setting>
        <Setting
          stacked
          label={t('projectSettings.worktrees.setup')}
          labelFor={`${id}-setup`}
          hint={t('projectSettings.worktrees.setupHint')}
          hintId={`${id}-setup-hint`}
          error={setup.error}
        >
          <Textarea
            id={`${id}-setup`}
            value={setup.value}
            rows={1}
            disabled={disabled}
            placeholder="pnpm install"
            spellCheck={false}
            aria-invalid={setup.error !== null || undefined}
            aria-describedby={`${id}-setup-hint`}
            className="max-h-32 min-h-8 resize-none py-1.5 font-mono text-code leading-[1.55]"
            onChange={(event) => setup.onChange(event.target.value)}
            onBlur={setup.commit}
            onKeyDown={setup.onKeyDown}
          />
        </Setting>
        {/* Hosts from before the setting do not answer it, and always stop after 10 minutes. */}
        {settings.setupMinutes !== undefined && (
          <Setting
            label={t('projectSettings.worktrees.limit')}
            labelId={`${id}-limit`}
            error={errors.setupMinutes}
          >
            <Select
              value={settings.setupMinutes}
              disabled={disabled}
              items={SETUP_MINUTES.map((minutes) => ({
                value: minutes,
                label: t('projectSettings.worktrees.minutes', { minutes }),
              }))}
              onValueChange={(minutes) =>
                void choose('setupMinutes', minutes ?? DEFAULT_SETUP_MINUTES)
              }
            >
              <SelectTrigger
                variant="quiet"
                size="sm"
                aria-labelledby={`${id}-limit`}
                className="-mr-1.5"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {SETUP_MINUTES.map((minutes) => (
                  <SelectItem key={minutes} value={minutes}>
                    {t('projectSettings.worktrees.minutes', { minutes })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Setting>
        )}
        <Setting
          label={t('projectSettings.worktrees.wait')}
          labelFor={`${id}-wait`}
          error={errors.waitForSetup}
        >
          <Switch
            id={`${id}-wait`}
            checked={settings.waitForSetup}
            disabled={disabled}
            onCheckedChange={(on) => void choose('waitForSetup', on)}
          />
        </Setting>
      </div>
      {/* Hosts from before the setting do not answer it, and always use a worktree. */}
      {settings.botsOnCurrentBranch !== undefined && (
        <div className="kettu-ps__card">
          <Setting
            label={t('projectSettings.worktrees.bots')}
            labelFor={`${id}-bots`}
            hint={t('projectSettings.worktrees.botsHint')}
            hintId={`${id}-bots-hint`}
            error={errors.botsOnCurrentBranch}
          >
            <Switch
              id={`${id}-bots`}
              checked={settings.botsOnCurrentBranch}
              disabled={disabled}
              aria-describedby={`${id}-bots-hint`}
              onCheckedChange={(on) => void choose('botsOnCurrentBranch', on)}
            />
          </Setting>
        </div>
      )}
    </>
  )
}
