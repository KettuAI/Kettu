import {
  ComputerIcon,
  FlowIcon,
  KanbanIcon,
  PencilEdit02Icon,
  PieChartIcon,
  Settings01Icon,
  StackStarIcon,
  Store01Icon,
  TimeScheduleIcon,
  UserMultipleIcon,
} from '@hugeicons/core-free-icons'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { SUBAGENT_ICON } from '@renderer/features/session/subagent/icon'
import { pluginPlace } from '@renderer/features/slots/place'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { useBotsStore } from '@renderer/stores/bots'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import type { HistoryPlace } from '@renderer/stores/view'
import { Glyph } from './glyph'
import { usePlaceTitle } from './place-title'

/** A place's mark in the history's lists: its session's agent, a task's ring, or the page's icon. */
export function PlaceIcon({ place }: { place: HistoryPlace }) {
  return (
    <span aria-hidden className="grid size-4 shrink-0 place-items-center text-icon">
      {place.kind === 'session' ? (
        <SessionMark sessionId={place.sessionId} />
      ) : place.kind === 'task' ? (
        <TaskMark taskId={place.taskId} />
      ) : (
        <PageIcon place={place} />
      )}
    </span>
  )
}

function SessionMark({ sessionId }: { sessionId: string }) {
  const summary = useSessionsStore((s) => s.byId[sessionId])
  if (!summary || summary.origin === 'subagent') return <Glyph icon={SUBAGENT_ICON} size={15} />
  return <AgentMark agent={summary.agentId} size={15} hostId={hostOfSession(summary)} />
}

function BotMark({ botId }: { botId: string | null }) {
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  if (!bot) return <Glyph icon={UserMultipleIcon} size={15} />
  return <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={20} />
}

function TaskMark({ taskId }: { taskId: string }) {
  const task = useTasksStore((s) => s.summaries[taskId])
  return task ? <TaskRing task={task} size={15} /> : <Glyph icon={FlowIcon} size={15} />
}

function PluginMark({ place }: { place: Extract<HistoryPlace, { kind: 'plugin-page' }> }) {
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  return <Glyph icon={pluginPlace({ byHost }, place, '').icon} size={15} />
}

function PageIcon({ place }: { place: HistoryPlace }) {
  switch (place.kind) {
    case 'settings':
      return <Glyph icon={Settings01Icon} size={15} />
    case 'overview':
      return <Glyph icon={KanbanIcon} size={15} />
    case 'usage':
      return <Glyph icon={PieChartIcon} size={15} />
    case 'routines':
    case 'routine':
      return <Glyph icon={TimeScheduleIcon} size={15} />
    case 'bot':
    case 'bot-settings':
      return <BotMark botId={place.botId} />
    case 'bot-edit':
      return <BotMark botId={place.botId} />
    case 'artifacts':
    case 'artifact':
      return <Glyph icon={StackStarIcon} size={15} />
    case 'marketplace':
      return <Glyph icon={Store01Icon} size={15} />
    case 'workflow-editor':
      return <Glyph icon={FlowIcon} size={15} />
    case 'remote-desktop-hub':
    case 'remote-desktop':
      return <Glyph icon={ComputerIcon} size={15} />
    case 'plugin-page':
      return <PluginMark place={place} />
    default:
      return <Glyph icon={PencilEdit02Icon} size={15} />
  }
}

export function PlaceTitle({ place, className }: { place: HistoryPlace; className?: string }) {
  return <span className={className}>{usePlaceTitle(place)}</span>
}
