// The command line's switch beside external MCP access: off by default, and once on, commands that
// run as they are pasted. Nothing goes on PATH or into a shell's profile.

import { useState } from 'react'
import { CommandLineIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveCliAgentsSettings, type CliAgentsCommand } from '@shared/cli-agents'
import { cmdCommandLine, posixCommandLine, powershellCommandLine } from '@shared/command-line'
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
import {
  DialogPart,
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, TrayLine } from './market-ui'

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
  const examples = [
    { id: 'run', args: runArgs },
    { id: 'list', args: ['list'] },
    { id: 'help', args: ['--help'] },
  ] as const
  const copyButton = (key: string, shell: Shell, line: string) => (
    <MarketButton key={key} onClick={() => copy(key, line)}>
      {copied === key
        ? t('builtin.external.copied')
        : shell.id === 'terminal'
          ? t('builtin.external.copyCommand')
          : t(`builtinPage.commandLine.copyFor.${shell.id}`)}
    </MarketButton>
  )

  return (
    <>
      <TrayLine
        icon={CommandLineIcon}
        title={t('builtinPage.commandLine.title')}
        line={
          error ??
          t(cli === null ? 'builtinPage.commandLine.missing' : 'builtinPage.commandLine.desc')
        }
      >
        {enabled && cli && (
          <MarketButton look="quiet" onClick={() => setOpen(true)}>
            {t('builtinPage.commandLine.more')}
          </MarketButton>
        )}
        <SettingSwitch
          label={t('builtinPage.commandLine.title')}
          checked={enabled}
          disabled={busy || (!cli && !enabled)}
          onChange={(next) => void toggle(next)}
        />
      </TrayLine>
      <MarketDialog open={open} onOpenChange={setOpen} width="wide">
        <MarketDialogHead
          tile={<GlyphTile icon={CommandLineIcon} />}
          title={t('builtinPage.commandLine.title')}
          line={t('builtinPage.commandLine.dialogDesc')}
        />
        <MarketDialogBody>
          {examples.map((example) => (
            <DialogPart
              key={example.id}
              label={t(`builtinPage.commandLine.examples.${example.id}.title`)}
            >
              <p className="mkt-note">{t(`builtinPage.commandLine.examples.${example.id}.desc`)}</p>
              {SHELLS.map((shell) => {
                const line = shell.line(argv(example.args))
                return line === null ? (
                  <p key={shell.id} className="mkt-note">
                    {t('builtinPage.commandLine.cmdUnavailable')}
                  </p>
                ) : (
                  <div key={shell.id} className="mkt-cmdline">
                    <code data-selectable="">{line}</code>
                    {copyButton(`${example.id}:${shell.id}`, shell, line)}
                  </div>
                )
              })}
            </DialogPart>
          ))}
          <p className="mkt-note">{t('builtinPage.commandLine.boundary')}</p>
        </MarketDialogBody>
      </MarketDialog>
    </>
  )
}
