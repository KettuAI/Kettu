// The command line's switch beside external MCP access: off by default, and once on, commands that
// run as they are pasted. Nothing goes on PATH or into a shell's profile.

import { useState } from 'react'
import { CommandLineIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveCliAgentsSettings, type CliAgentsCommand } from '@shared/cli-agents'
import { cmdCommandLine, posixCommandLine, powershellCommandLine } from '@shared/command-line'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { copyOrTell } from '@renderer/lib/clipboard'
import { resolveHostDefaultAgent } from '@renderer/features/session/new-session/default-agent'
import { menuAgents } from '@renderer/features/session/new-session/start-options'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWindows } from '@renderer/lib/platform'
import { usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useHostDefaultAgent, useHostScope } from '@renderer/stores/host-scope'
import { isProjectArchived, useProjectsStore } from '@renderer/stores/projects'

interface Shell {
  id: 'terminal' | 'powershell' | 'cmd'
  line(argv: readonly string[]): string | null
}

const SHELLS: readonly Shell[] = isWindows
  ? [
      { id: 'powershell', line: powershellCommandLine },
      { id: 'cmd', line: cmdCommandLine },
    ]
  : [{ id: 'terminal', line: posixCommandLine }]

/** Copies text, and names the copy that was last made for a moment. */
function useCopied(): [string | null, (key: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null)
  const copy = (key: string, text: string): void => {
    void copyOrTell(text, () => {
      setCopied(key)
      window.setTimeout(() => setCopied((last) => (last === key ? null : last)), 1800)
    })
  }
  return [copied, copy]
}

/** The options of `run` for this computer: its latest project and default agent. */
function useRunArgs(): string[] {
  const { t } = useTranslation('marketplace')
  const project = useProjectsStore(
    (s) =>
      s.projects.find((p) => hostOfPath(p.path) === null && !p.missing && !isProjectArchived(p))
        ?.path,
  )
  const setting = useHostDefaultAgent(null)
  const agent = useAgentsStore(
    (s) =>
      resolveHostDefaultAgent(null, s, setting) ?? menuAgents(usableAgents(s.order, s.byId))[0]?.id,
  )
  return [
    'run',
    '--project',
    project ?? '.',
    '--agent',
    agent ?? 'claude-code',
    '--prompt',
    t('builtinPage.commandLine.prompt'),
  ]
}

export function CommandLineAccess({ cli }: { cli: CliAgentsCommand | null | undefined }) {
  const { t } = useTranslation('marketplace')
  const { useSettingsStore } = useHostScope()
  const enabled = useSettingsStore((s) => resolveCliAgentsSettings(s.settings.cli?.agents).enabled)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [copied, copy] = useCopied()
  const runArgs = useRunArgs()

  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await useSettingsStore.getState().update({ cli: { agents: { enabled: next } } })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const argv = (args: readonly string[]): string[] =>
    cli ? [cli.command, ...cli.args, ...args] : []
  const copyLabel = (key: string, shell: Shell): string => {
    if (copied === key) return t('builtin.external.copied')
    return shell.id === 'terminal'
      ? t('builtin.external.copyCommand')
      : t(`builtinPage.commandLine.copyFor.${shell.id}`)
  }
  const examples = [
    { id: 'run', args: runArgs },
    { id: 'list', args: ['list'] },
    { id: 'help', args: ['--help'] },
  ] as const

  return (
    <>
      <div className="mx-cardli">
        <span className="mx-cardli__ic" aria-hidden="true">
          <Icon icon={CommandLineIcon} size={15} />
        </span>
        <div className="mx-cardli__body">
          <div className="mx-cardli__title">{t('builtinPage.commandLine.title')}</div>
          <div className="mx-cardli__sub">{t('builtinPage.commandLine.desc')}</div>
        </div>
        <div className="mx-cardli__end">
          <SettingSwitch
            label={t('builtinPage.commandLine.title')}
            checked={enabled}
            disabled={busy || (!cli && !enabled)}
            onChange={(next) => void toggle(next)}
          />
        </div>
      </div>
      {cli === null && <p className="mx-bi-cli-note">{t('builtinPage.commandLine.missing')}</p>}
      {error && (
        <p role="alert" className="k-mkt-error mx-bi-cli-note">
          {error}
        </p>
      )}
      {enabled &&
        cli &&
        (() => {
          const runArgv = argv(runArgs)
          const rendered = SHELLS.map((shell) => ({ shell, line: shell.line(runArgv) }))
          const preview = rendered.find((item) => item.line !== null)?.line ?? null
          const hasCmdUnavailable = rendered.some(
            (item) => item.shell.id === 'cmd' && item.line === null,
          )
          return (
            <div className="mx-bi-ext-foot">
              {preview !== null && (
                <code className="mx-bi-cli-code" data-selectable="">
                  {preview}
                </code>
              )}
              {rendered.map(({ shell, line }) =>
                line === null ? null : (
                  <Button
                    key={shell.id}
                    size="sm"
                    variant="secondary"
                    onClick={() => copy(shell.id, line)}
                  >
                    {copyLabel(shell.id, shell)}
                  </Button>
                ),
              )}
              <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
                {t('builtinPage.commandLine.more')}
              </Button>
              {hasCmdUnavailable && (
                <p className="mx-bi-cli-unavailable">
                  {t('builtinPage.commandLine.cmdUnavailable')}
                </p>
              )}
            </div>
          )
        })()}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent showCloseButton>
          <DialogHeader>
            <DialogTitle>{t('builtinPage.commandLine.title')}</DialogTitle>
            <DialogDescription>{t('builtinPage.commandLine.dialogDesc')}</DialogDescription>
          </DialogHeader>
          <div className="mx-bi-cli-list">
            {examples.map((example) => (
              <section key={example.id}>
                <h4>{t(`builtinPage.commandLine.examples.${example.id}.title`)}</h4>
                <p>{t(`builtinPage.commandLine.examples.${example.id}.desc`)}</p>
                {SHELLS.map((shell) => {
                  const key = `${example.id}:${shell.id}`
                  const line = shell.line(argv(example.args))
                  if (line === null) {
                    return (
                      <p key={shell.id} className="mx-bi-cli-unavailable">
                        {t('builtinPage.commandLine.cmdUnavailable')}
                      </p>
                    )
                  }
                  return (
                    <div key={shell.id} className="mx-bi-cli-line">
                      <code className="mx-bi-cli-code" data-selectable="">
                        {line}
                      </code>
                      <Button size="sm" variant="secondary" onClick={() => copy(key, line)}>
                        {copyLabel(key, shell)}
                      </Button>
                    </div>
                  )
                })}
              </section>
            ))}
            <p>{t('builtinPage.commandLine.boundary')}</p>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
