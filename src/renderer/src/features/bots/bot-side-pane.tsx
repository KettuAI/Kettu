// Bot v3 原生融合侧边栏内容分发器：在 SidePanelArea 的 32px 标签行内直接渲染任务、记忆速查与工作区预览。

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { botHost } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useHostsStore, useLocalHostLabel, useOtherHost } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useWebHostStore } from '@renderer/stores/web-host'
import { botOfPanel, panelSession, useViewStore, type BotSingleTab } from '@renderer/stores/view'
import { BotTasksPane } from './bot-panel'
import { BotMemoryView, BotSpaceView } from './bot-panel-views'
import './bot-pages.css'

/** 根据当前侧栏标识解析所属 Bot ID（兼容未创建主会话的 bot:<id> 与已创建的主对话会话）。 */
function useBotIdForPanel(panel: string): string | null {
  const fromKey = botOfPanel(panel)
  const pagePanel = useViewStore((s) => s.botPagePanel)
  const sessionId = panelSession(panel)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  if (fromKey) return fromKey
  if (pagePanel?.panel === panel) return pagePanel.botId
  if (summary?.origin === 'bot_main' && summary.bot?.botId) return summary.bot.botId
  return null
}

/**
 * 原生 SidePanelArea 的 Bot 专属面板入口：按标签种类渲染任务流、记忆纯净速查或工作区文件预览。
 */
export default function BotSidePane({ kind, panel }: { kind: BotSingleTab; panel: string }) {
  const { t } = useTranslation('bots')
  const botId = useBotIdForPanel(panel)
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  const proposals = useBotsStore((s) => (botId ? s.memoryProposals[botId] : undefined))
  const loadProposals = useBotsStore((s) => s.loadMemoryProposals)
  const homeHostId = useBotsStore((s) => (botId ? (s.homes?.[botId] ?? botHost(botId)) : null))
  const home = useOtherHost(homeHostId)
  const offline = !!home && isAway(home.connection)
  const localName = useLocalHostLabel(t('thisComputer'))
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const webHostName = useWebHostStore((s) => s.host?.name?.trim() || null)
  const hostName = home?.name ?? selfName ?? webHostName ?? localName

  useEffect(() => {
    if (!botId) return
    void loadProposals(botId).catch(() => {})
  }, [botId, loadProposals])

  if (!bot) {
    return <div className="kbp-none">{t('manage.missing')}</div>
  }

  if (kind === 'botTasks') {
    return <BotTasksPane key={bot.id} bot={bot} offlineHost={offline ? hostName : null} />
  }
  if (kind === 'botMemory') {
    return (
      <div className="kbp-native-pane">
        <BotMemoryView key={bot.id} bot={bot} proposals={proposals ?? []} />
      </div>
    )
  }
  return (
    <div className="kbp-native-pane">
      <BotSpaceView key={bot.id} bot={bot} />
    </div>
  )
}
