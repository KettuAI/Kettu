import type { ReactNode } from 'react'
import type { ComponentData } from '@shared/theme-components/catalog'
import { known } from '@renderer/features/theme-components/data'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'

type Data = ComponentData<'bots.task'>

/** A task in a Bot's column, as Kettu draws it (`children`) or as the theme does. */
export function TaskPart({
  kind,
  state,
  title,
  detail,
  status,
  working = false,
  time,
  project,
  branch,
  mark,
  actions,
  onOpen,
  children,
}: {
  kind: 'session' | 'workflow' | 'handoff'
  state: 'needs_you' | 'running' | 'queued' | 'waiting_host' | 'done' | 'ended'
  working?: boolean
  mark: ReactNode
  /** What it offers, with what each asks. */
  actions: ReactNode
  onOpen: () => void
  children: ReactNode
} & Pick<Data, 'title'> & {
    [K in 'detail' | 'status' | 'time' | 'project' | 'branch']?: string | null
  }) {
  return (
    <ThemePart
      id="bots.task"
      draw={() => {
        const waiting = state === 'needs_you'
        const full = waiting || state === 'waiting_host'
        const facts = known({ detail, status, time, project, branch })
        return {
          data: { kind, state, title, working, waiting, full, ...facts },
          parts: { mark, actions },
          root: {
            render: (
              <div
                {...opensOnPress(onOpen)}
                data-waiting={waiting || undefined}
                data-full={full || undefined}
              />
            ),
          },
        }
      }}
    >
      {children}
    </ThemePart>
  )
}
