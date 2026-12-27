// The controls of Git and worktrees.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AUTOFIX_FAILURES_NUMBER_FIELD } from '@shared/number-field'
import { NEW_SESSION_WORKSPACES, normalizeNewSessionWorkspace } from '@shared/settings'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { isWeb } from '@renderer/lib/platform'
import { openProjectSettings } from '@renderer/features/project-settings/project-settings-model'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHost } from '@renderer/stores/hosts'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { closeSettings, useViewStore } from '@renderer/stores/view'
import { homeStart } from '@renderer/web/host-path'
import { askHostPath } from '@renderer/web/host-path-request'
import {
  ControlError,
  CopyAction,
  LoadingDots,
  Masked,
  MiddlePath,
  Pill,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from './controls'
import { NumberField } from './number-field'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

function ToolsPending() {
  const { t } = useTranslation()
  const { useGitStore, loadGitTools } = useHostScope()
  const error = useGitStore((s) => s.toolsError)
  if (!error) return <LoadingDots className="size-3" />
  return (
    <>
      <ControlError error={error} />
      <SetButton onClick={() => void loadGitTools()}>{t('actions.retry')}</SetButton>
    </>
  )
}

export function GitTool() {
  const { t } = useTranslation('settings')
  const { useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  if (!tools) return <ToolsPending />
  const { found, version } = tools.git
  if (!found) return <Pill>{t('git.git.notFound')}</Pill>
  return (
    <>
      {version && (
        <span className="k-mono k-muted" data-selectable="">
          {version}
        </span>
      )}
      <Pill tone="success">{t('git.git.found')}</Pill>
    </>
  )
}

// i18next fills a value with this, so the sentence can be split where the value goes, to mark it up.
const SLOT = '\uE001'

export function GhTool() {
  const { t } = useTranslation('settings')
  const { useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  if (!tools) return <ToolsPending />
  const { gh } = tools
  if (gh.state === 'not-installed') {
    return (
      <a href="https://cli.github.com" target="_blank" rel="noreferrer" className="k-link">
        {t('git.gh.install')}
      </a>
    )
  }
  if (gh.state === 'signed-out') {
    // The row's description says what to do about it.
    if (gh.invalidTokenVariable) {
      return (
        <Pill tone="warning">
          {t('git.gh.invalidToken', { variable: gh.invalidTokenVariable })}
        </Pill>
      )
    }
    return (
      <>
        <code className="k-code">gh auth login</code>
        <CopyAction text="gh auth login" label={t('git.gh.copyCommand')} />
        <Pill tone="warning">{t('git.gh.signedOut')}</Pill>
      </>
    )
  }
  const [before = '', after = ''] = gh.account
    ? t('git.gh.signedInAs', { account: SLOT }).split(SLOT)
    : [t('git.gh.signedIn')]
  return (
    <>
      <span className="k-value" title={gh.version ? `gh ${gh.version}` : undefined}>
        {before}
        {gh.account && <Masked>{gh.account}</Masked>}
        {after}
      </span>
      <Pill tone="success">{t('git.gh.ready')}</Pill>
    </>
  )
}

export function BackgroundFetch() {
  const { t } = useTranslation('settings')
  const checked = useSettings().git.backgroundFetch
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('git.fetch.name')}
        checked={checked}
        onChange={(v) => apply({ git: { backgroundFetch: v } })}
      />
    </>
  )
}

/** Default workspace policy for new project sessions on this host. */
export function NewSessionWorkspaceChoice() {
  const { t } = useTranslation('settings')
  const value = normalizeNewSessionWorkspace(useSettings().git.newSessionWorkspace)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('git.newSessionWorkspace.name')}
        value={value}
        options={NEW_SESSION_WORKSPACES.map((mode) => ({
          value: mode,
          label: t(`git.newSessionWorkspace.${mode}`),
          hint: t(`git.newSessionWorkspace.${mode}Hint`),
        }))}
        onChange={(v) => apply({ git: { newSessionWorkspace: v } })}
      />
    </>
  )
}

/**
 * Where the host puts new worktrees: next to each project, or a folder chosen on that host, with
 * this computer's folder dialog or, for another host or the web client, the host's path picker.
 */
export function WorktreeLocation() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const other = useOtherHost(hostId)
  const targetPlatform = useHostPlatform()
  const root = useSettings().git.worktreeRoot
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const choose = async () => {
    setPickError(null)
    try {
      let path: string | null
      if (hostId === null && !isWeb) path = await window.kettu.dialogs.openProject()
      else {
        path = await askHostPath({
          purpose: 'worktreeRoot',
          initial: root ?? homeStart(targetPlatform),
          ...(hostId === null
            ? {}
            : { on: { hostId, name: other?.name ?? '', platform: targetPlatform } }),
        })
      }
      if (path) apply({ git: { worktreeRoot: path } })
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }
  return (
    <>
      <ControlError error={error ?? pickError} />
      {root ? (
        <MiddlePath path={root} className="k-value k-mono" />
      ) : (
        <span className="k-value">{t('git.worktreeRoot.nextToProject')}</span>
      )}
      <SetButton onClick={() => void choose()}>{t('git.worktreeRoot.choose')}</SetButton>
      {root && (
        <SetButton variant="ghost" onClick={() => apply({ git: { worktreeRoot: null } })}>
          {t('git.worktreeRoot.reset')}
        </SetButton>
      )}
    </>
  )
}

/** Pointer to the per-project "Let Bots work on the current branch" switch in Project settings. */
export function BotsOnCurrentBranchPointer() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const activePath = useViewStore((s) => s.projectPath)
  const project = useProjectsStore((s) => {
    if (!activePath) return null
    const found = s.projects.find((item) => item.path === activePath)
    if (!found || found.missing || hostOfPath(found.path) !== hostId) return null
    if (found.repositories && !isProjectRepository(found)) return null
    return found
  })
  if (!project) {
    return <span className="k-value">{t('git.botsOnCurrentBranch.value')}</span>
  }
  return (
    <SetButton
      onClick={() => {
        closeSettings()
        openProjectSettings(project, 'worktrees')
      }}
    >
      {t('git.botsOnCurrentBranch.openProject', { name: project.name })}
    </SetButton>
  )
}

/** Default consecutive PR AutoFix failure threshold before halting. */
export function AutoFixMaxFailures() {
  const { t } = useTranslation('settings')
  const value = useSettings().git.autoFixMaxFailures
  const [apply, error] = useApply()

  return (
    <>
      <ControlError error={error} />
      <NumberField
        label={t('git.autoFixMaxFailures.name')}
        value={value}
        spec={AUTOFIX_FAILURES_NUMBER_FIELD}
        data-number-field="autofix-max-failures"
        onChange={(next) => {
          if (next !== null) apply({ git: { autoFixMaxFailures: next } })
        }}
      />
    </>
  )
}
