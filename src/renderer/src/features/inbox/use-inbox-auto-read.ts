import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { botKey, hostOfSessionKey as hOf, sessionKeyForHost } from '@renderer/lib/host'
import * as vis from '@renderer/lib/page-visibility'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { useInboxUiStore } from './inbox-store'
import type { InboxSenderRow } from './senders-model'
const BOX = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const SIDE = '[data-sidebar-activity-view],.ui-as-side,.kettu-ab-panel'
const rev = (i: AgentInboxItem) => `${i.updatedAt}|${i.title}|${i.context ?? ''}|${i.times ?? 0}`
const st = (k: string, s = useSessionsStore.getState().byId, b = useBotsStore.getState().byId) =>
  k[0] === 's' ? s[k.slice(2)] && s[k.slice(2)]!.attention === 'unread' : b[k.slice(2)]?.unread
const snapAck = (b = useAgentInboxStore.getState().byId, ids = new Set<string>()) => {
  for (const k in useSessionsStore.getState().byId) if (st(`s:${k}`)) ids.add(`s:${k}`)
  for (const k in useBotsStore.getState().byId) if (st(`b:${k}`)) ids.add(`b:${k}`)
  return { items: new Map(Object.values(b).map((i) => [i.id, rev(i)])), ids }
}
function isAckKey(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false
  if (/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)) return false
  const t = e.target instanceof Element ? e.target : null
  const ed = t?.closest('input,textarea,select,.cm-editor') || (t as HTMLElement)?.isContentEditable
  const nav = /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !ed && !t?.closest(SIDE)
  return !!t?.closest(BOX) || (nav && !useInboxUiStore.getState().requestCardOpen)
}
const isFg = () => !vis.isPageHidden() && !vis.isWindowUnfocused() && document.hasFocus()
export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [fg, setFg] = useState(isFg)
  const byId = useAgentInboxStore((s) => s.byId)
  const [ack, setAck] = useState(snapAck)
  useEffect(() => {
    const [t0, ac, pend] = [Date.now(), new AbortController(), new Set<string>()]
    const seed = (a: typeof ack, pre: AgentInboxItem[]) => {
      if (!pre.length) return a
      const hs = useAgentInboxStore.getState().hosts
      const [items, ids] = [new Map(a.items), new Set(a.ids)]
      for (const i of pre) {
        const [h, b] = [hs[i.id] ?? null, i.botId || (i.sender?.kind === 'bot' ? i.sender.id : '')]
        const [sid, bid] = [sessionKeyForHost(i.sessionId, h), b && botKey(h, b)]
        items.set(i.id, rev(i))
        for (const k of [sid && `s:${sid}`, bid && `b:${bid}`])
          if (k) (st(k) === undefined ? pend : st(k) ? ids : null)?.add(k)
      }
      return { items, ids }
    }
    seed(snapAck(), Object.values(useAgentInboxStore.getState().byId))
    const hydrate = () => {
      const hit = [...pend].filter((k) => st(k) !== undefined && pend.delete(k) && st(k))
      if (hit.length) setAck((a) => ({ items: a.items, ids: new Set([...a.ids, ...hit]) }))
    }
    const cap = { capture: true, signal: ac.signal }
    const [sync, snap] = [() => setFg(isFg()), () => setAck(snapAck())]
    const ov = (s: { sidebarResetSeq: { overview: number } }) => s.sidebarResetSeq.overview
    const hk = (s: { heldUnreadSenderKey: string | null }) => s.heldUnreadSenderKey
    const unsubs = [
      vis.subscribePageVisibility(sync),
      vis.subscribeWindowBlurred(sync),
      useSessionsStore.subscribe(hydrate),
      useBotsStore.subscribe(hydrate),
      useViewStore.subscribe((s, p) => ov(s) !== ov(p) && isFg() && snap()),
      useInboxUiStore.subscribe((s, p) => hk(s) && hk(s) !== hk(p) && snap()),
      useAgentInboxStore.subscribe((s, p) => {
        pend.forEach((k) => hOf(k.slice(2)) && !s.loadedHosts[hOf(k.slice(2))!] && pend.delete(k))
        const add = (i: AgentInboxItem, h = s.hosts[i.id] ?? 'local') =>
          i.updatedAt <= t0 && !!s.loadedHosts[h] && !p.loadedHosts[h]
        const pre = Object.values(s.byId).filter((i) => add(i))
        setAck((a) => seed(a, pre))
      }),
    ]
    const onDown = (e: Event) => isFg() && (e.target as Element | null)?.closest?.(BOX) && snap()
    for (const k of ['focus', 'blur'] as const) window.addEventListener(k, sync, cap)
    window.addEventListener('pointerdown', onDown, cap)
    window.addEventListener('keydown', (e) => isFg() && isAckKey(e) && snap(), cap)
    return () => (unsubs.forEach((u) => u()), ac.abort())
  }, [])
  const { session: s, bot, sessionId: sid } = sender ?? {}
  if (!fg || !sender || (bot?.unread && !ack.ids.has(`b:${bot.id}`))) return false
  if (s?.attention === 'unread' && !s.manualUnread && sid && !ack.ids.has(`s:${sid}`)) return false
  const ok = (i?: AgentInboxItem) => !i?.unread || ack.items.get(i.id) === rev(i)
  return sender.itemIds.every((id) => ack.items.has(id) && ok(byId[id]))
}
