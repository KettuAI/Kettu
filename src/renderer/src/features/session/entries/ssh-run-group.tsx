import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { Icon } from '@renderer/components/affect/app-shell'
import { ToolCallGroup } from '@renderer/components/affect/tool-call-card'
import { cn } from '@renderer/lib/utils'
import { useFindRevealGroupNonce } from '@renderer/stores/find'
import { isFresh, useThreadsStore } from '@renderer/stores/threads'
import { sshExecOfCall } from '../thread-items'
import { useEntryAnimation } from '../use-thread'
import { sshStepFacts } from './ssh-call'
import { StepCard, StepStub } from './tool-call'
import { ToolCard } from './tool-card'
import { stackedGlyphs, stepFacts, useToolCallLabels } from './tool-call-model'
import {
  expandPrefsKey,
  shouldAutoExpandGroup,
  useAutoExpand,
  useThreadExpandPrefs,
} from './use-opened'

interface SshRunGroupProps {
  sessionId: string
  entryIds: string[]
  projectPath: string
  agentName: string
}

/**
 * SSH commands that succeeded one after another as one line ("Ran 12 SSH commands on 1 server"),
 * opening to a card for each, with the thoughts between them. One command shows as its card alone.
 */
export const SshRunGroup = memo(function SshRunGroup(props: SshRunGroupProps) {
  const { entryIds, ...rest } = props
  return entryIds.length === 1 ? (
    <ToolCard {...rest} entryId={entryIds[0]!} />
  ) : (
    <SshCommands {...props} />
  )
}, sameSshRun)

function SshCommands({ sessionId, entryIds, projectPath }: SshRunGroupProps) {
  const { t } = useTranslation('session')
  const labels = useToolCallLabels()
  const animation = useEntryAnimation(sessionId, entryIds[0]!)
  const entries = useThreadsStore(
    useShallow((s) => {
      const byId = s.replicas[sessionId]?.state?.byId
      return entryIds.map((id) => byId?.[id])
    }),
  )
  const execs = useThreadsStore(
    useShallow((s) => entryIds.map((id) => sshExecOfCall(s.replicas[sessionId]?.state, id))),
  )
  const { commands, servers, duration } = useMemo(() => {
    const ids = new Set<string>()
    let ran = 0
    let time = 0
    for (const exec of execs) {
      if (!exec?.outcome || !('nodes' in exec.outcome)) continue
      ran++
      time += exec.outcome.durationMs
      for (const node of exec.outcome.nodes) ids.add(node.serverId)
    }
    return { commands: ran, servers: ids.size, duration: time }
  }, [execs])
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealGroupNonce(sessionId, entryIds)
  const { open, opened, onOpenChange } = useAutoExpand(
    shouldAutoExpandGroup(prefs),
    expandPrefsKey(prefs),
    revealNonce,
  )
  const label = t('ssh.exec.ran', {
    count: commands,
    servers: t('ssh.exec.servers', { count: servers }),
  })
  const shown = entries.filter((entry) => entry !== undefined)
  return (
    <ToolCallGroup
      className={cn('min-w-0', animation)}
      label={label}
      runningLabel={label}
      chevron="before"
      labels={labels}
      duration={duration}
      icons={stackedGlyphs(sessionId, shown).map(({ id, glyph }) => ({
        key: id,
        icon: <Icon icon={glyph} size={14} />,
      }))}
      open={open}
      onOpenChange={onOpenChange}
    >
      {entries.map((entry, index) => {
        const step = entry && stepFacts(sessionId, entry)
        if (!step) return null
        const { glyph, ...own } = step
        const exec = execs[index]
        const facts = exec ? sshStepFacts(own, exec) : own
        const icon = <Icon icon={glyph} size={14} />
        const next = entries[index + 1]
        if (!opened) return <StepStub key={entry.id} {...facts} icon={icon} />
        return (
          <StepCard
            key={entry.id}
            {...facts}
            icon={icon}
            sessionId={sessionId}
            entry={entry}
            projectPath={projectPath}
            labels={labels}
            rail
            leads={next !== undefined && isFresh(sessionId, next.id)}
          />
        )
      })}
    </ToolCallGroup>
  )
}

// The thread rebuilds its items on every change of shape, so the ids arrive as a new array.
function sameSshRun(a: SshRunGroupProps, b: SshRunGroupProps): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.projectPath === b.projectPath &&
    a.agentName === b.agentName &&
    a.entryIds.length === b.entryIds.length &&
    a.entryIds.every((id, i) => id === b.entryIds[i])
  )
}
