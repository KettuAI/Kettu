import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useFindRevealGroupNonce } from '@renderer/stores/find'
import type { TurnStepChild } from '../thread-items'
import { Entry } from './entry'
import { RunGroup, type RunFold } from './run-group'
import {
  resolveTurnStepsOpen,
  setTurnStepsExpanded,
  useTurnStepsManualOpen,
} from './turn-steps-model'

interface TurnStepsGroupProps {
  sessionId: string
  itemKey: string
  entryIds: string[]
  childrenItems: TurnStepChild[]
  projectPath: string
  agentName: string
}

interface FoldLayout {
  stepIds: string[]
  signature: string
  rows: RunFold['rows']
  own: RunFold['own']
  messages: number
}

/**
 * The steps of every run in order, with the agent's words and the entries that keep their own
 * look placed before the step that came after them.
 */
function foldLayout(
  children: readonly TurnStepChild[],
  entry: ((id: string) => ReactNode) | null,
): FoldLayout {
  const stepIds: string[] = []
  const rows: { key: string; before: string | null; kind: 'message' | 'other'; node: ReactNode }[] =
    []
  const own = new Map<string, ReactNode>()
  let pending: typeof rows = []
  let signature = ''
  let messages = 0
  const step = (id: string): void => {
    for (const row of pending) row.before = id
    pending = []
    stepIds.push(id)
  }
  for (const child of children) {
    if (child.type === 'run') {
      signature += child.signature
      for (const id of child.ids) step(id)
      continue
    }
    signature += child.char
    if (child.char === 'r') {
      own.set(child.id, entry ? entry(child.id) : null)
      step(child.id)
      continue
    }
    if (child.char === 'a') messages++
    const row = {
      key: child.key,
      before: null,
      kind: child.char === 'a' ? ('message' as const) : ('other' as const),
      node: entry ? entry(child.id) : null,
    }
    rows.push(row)
    pending.push(row)
  }
  return { stepIds, signature, rows, own, messages }
}

/**
 * A finished turn's work, thoughts and the agent's words before its reply, folded into one run's
 * line above the reply when auto-collapse after a turn is on. Opening it lays every step on one
 * rail with the words where they came; the open state outlives re-renders and virtualization.
 */
export const TurnStepsGroup = memo(function TurnStepsGroup({
  sessionId,
  itemKey,
  entryIds,
  childrenItems,
  projectPath,
  agentName,
}: TurnStepsGroupProps) {
  const { t } = useTranslation('session')
  const manualOpen = useTurnStepsManualOpen(sessionId, itemKey)
  const revealNonce = useFindRevealGroupNonce(sessionId, entryIds)
  const [dismissedRevealNonce, setDismissedRevealNonce] = useState(0)
  const open = resolveTurnStepsOpen(manualOpen, revealNonce, dismissedRevealNonce)
  const [everOpened, setEverOpened] = useState(open)
  if (open && !everOpened) setEverOpened(true)

  const onOpenChange = useCallback(
    (next: boolean) => {
      if (revealNonce > dismissedRevealNonce) setDismissedRevealNonce(revealNonce)
      setTurnStepsExpanded(sessionId, itemKey, next)
    },
    [revealNonce, dismissedRevealNonce, sessionId, itemKey],
  )

  const layout = useMemo(
    () =>
      foldLayout(
        childrenItems,
        everOpened
          ? (id) => (
              <Entry
                key={id}
                sessionId={sessionId}
                entryId={id}
                projectPath={projectPath}
                agentName={agentName}
              />
            )
          : null,
      ),
    [childrenItems, everOpened, sessionId, projectPath, agentName],
  )

  const messages =
    layout.messages > 0 ? t('turnCollapse.messages', { count: layout.messages }) : null
  const fold = useMemo<RunFold>(
    () => ({
      open,
      onOpenChange,
      rows: layout.rows,
      own: layout.own,
      extra: messages ? [messages] : [],
    }),
    [open, onOpenChange, layout, messages],
  )

  if (layout.stepIds.length === 0) return null

  return (
    <RunGroup
      sessionId={sessionId}
      entryIds={layout.stepIds}
      signature={layout.signature}
      projectPath={projectPath}
      agentName={agentName}
      latest={false}
      fold={fold}
    />
  )
}, sameTurnStepsGroup)

function sameChildren(a: readonly TurnStepChild[], b: readonly TurnStepChild[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ca = a[i]!
    const cb = b[i]!
    if (ca.type !== cb.type || ca.key !== cb.key) return false
    if (ca.type === 'run' && cb.type === 'run') {
      if (
        ca.signature !== cb.signature ||
        ca.ids.length !== cb.ids.length ||
        !ca.ids.every((id, j) => id === cb.ids[j])
      ) {
        return false
      }
    } else if (ca.type === 'entry' && cb.type === 'entry') {
      if (ca.id !== cb.id || ca.char !== cb.char) return false
    }
  }
  return true
}

function sameTurnStepsGroup(a: TurnStepsGroupProps, b: TurnStepsGroupProps): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.itemKey === b.itemKey &&
    a.projectPath === b.projectPath &&
    a.agentName === b.agentName &&
    a.entryIds.length === b.entryIds.length &&
    a.entryIds.every((id, i) => id === b.entryIds[i]) &&
    sameChildren(a.childrenItems, b.childrenItems)
  )
}
