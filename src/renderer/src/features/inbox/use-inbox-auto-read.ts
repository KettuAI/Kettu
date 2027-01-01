import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { hostListed, subscribeHostLists } from '@renderer/app/host-sessions'
import { botKey, hostOfSessionKey as hOf, sessionKeyForHost as sKey } from '@renderer/lib/host'
import * as vis from '@renderer/lib/page-visibility'
import { useAgentInboxStore as useInbox } from '@renderer/stores/agent-inbox'
import { useBotsStore as useBots } from '@renderer/stores/bots'
import { useSessionsStore as useSess } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { useInboxUiStore as useUi } from './inbox-store'
import type { InboxSenderRow } from './senders-model'
const BOX = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const SIDE = '[data-sidebar-activity-view],.ui-as-side,.kettu-ab-panel'
const rev = (i: AgentInboxItem) => `${i.updatedAt}|${i.title}|${i.context ?? ''}|${i.times ?? 0}`
const st = (k: string, s = useSess.getState().byId, b = useBots.getState().byId) =>
  k[0] === 's' ? s[k.slice(2)] && s[k.slice(2)]!.attention === 'unread' : b[k.slice(2)]?.unread
const rdy = (k: string, h = hOf(k.slice(2)), s = useSess.getState(), b = useBots.getState()) =>
  k[0] === 's' ? (h ? hostListed(h) : s.loaded) : !!(h ? b.loadedHosts[h] : b.loaded)
const snapAck = (u = new Set<string>()) => {
  for (const k in useSess.getState().byId) if (st(`s:${k}`)) u.add(`s:${k}`)
  for (const k in useBots.getState().byId) if (st(`b:${k}`)) u.add(`b:${k}`)
  return { m: new Map(Object.values(useInbox.getState().byId).map((i) => [i.id, rev(i)])), u }
}
function isAckKey(e: KeyboardEvent, t = e.target instanceof Element ? e.target : null): boolean {
  if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false
  if (/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)) return false
  const ed = t?.closest('input,textarea,select,.cm-editor') || (t as HTMLElement)?.isContentEditable
  const nav = /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !ed && !t?.closest(SIDE)
  return !!t?.closest(BOX) || (nav && !useUi.getState().requestCardOpen)
}
const isFg = () => !vis.isPageHidden() && !vis.isWindowUnfocused() && document.hasFocus()
export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [fg, setFg] = useState(isFg)
  const byId = useInbox((s) => s.byId)
  const [ack, setAck] = useState(snapAck)
  useEffect(() => {
    const [t0, ac, lv] = [Date.now(), new AbortController(), new Set<string>()]
    const fix = (a: typeof ack, kind: string, fn?: (h: string | null) => unknown) => {
      const [s, u] = [useInbox.getState(), new Set([...a.u].filter((k) => st(k)))]
      let m = a.m
      for (const i of fn ? Object.values(s.byId) : []) {
        const h = s.hosts[i.id] ?? null
        if (i.updatedAt > t0 || !fn!(h) || (kind !== 'a' && !m.has(i.id))) continue
        if (kind === 'a') m = (m === a.m ? new Map(m) : m).set(i.id, rev(i))
        const b = i.botId || (i.sender?.kind === 'bot' ? i.sender.id : '')
        const sk = kind !== 'b' && i.sessionId ? `s:${sKey(i.sessionId, h)}` : ''
        for (const k of [sk, kind !== 's' && b ? `b:${botKey(h, b)}` : ''])
          if (k && st(k) && !lv.has(k) && (rdy(k) || (kind === 'a' && k[0] === 's'))) u.add(k)
      }
      return m !== a.m || u.size !== a.u.size || [...u].some((k) => !a.u.has(k)) ? { m, u } : a
    }
    const cap = { capture: true, signal: ac.signal }
    const [sync, snap] = [() => setFg(isFg()), () => (lv.clear(), setAck(snapAck()))]
    const ov = (s: { sidebarResetSeq: { overview: number } }) => s.sidebarResetSeq.overview
    const hk = (s: { heldUnreadSenderKey: string | null }) => s.heldUnreadSenderKey
    const ih = (h: string | null, s = useInbox.getState()) => s.loadedHosts[h || 'local']
    const unsubs = [
      vis.subscribePageVisibility(sync),
      vis.subscribeWindowBlurred(sync),
      subscribeHostLists((rh) => hostListed(rh) && setAck((a) => fix(a, 's', (h) => h === rh))),
      useSess.subscribe(({ byId: n, loaded: d }, p) => {
        for (const k of Object.keys(n).filter((x) => n[x] !== p.byId[x] && !rdy(`s:${x}`)))
          void (hOf(k) ? setTimeout(() => !rdy(`s:${k}`) && lv.add(`s:${k}`)) : lv.add(`s:${k}`))
        setAck((a) => fix(a, 's', !p.loaded && d ? (h) => !h : undefined))
      }),
      useBots.subscribe(({ byId: n, loadedHosts: l, loaded: d }, p) => {
        for (const k in n) if (n[k] !== p.byId[k] && !rdy(`b:${k}`)) lv.add(`b:${k}`)
        setAck((a) => fix(a, 'b', (h) => (h ? l[h] && !p.loadedHosts[h] : d && !p.loaded)))
      }),
      useViewStore.subscribe((s, p) => ov(s) !== ov(p) && isFg() && snap()),
      useUi.subscribe((s, p) => hk(s) && hk(s) !== hk(p) && snap()),
      useInbox.subscribe((s, p) => setAck((a) => fix(a, 'a', (h) => ih(h, s) && !ih(h, p)))),
    ]
    const onDown = (e: Event) => isFg() && (e.target as Element | null)?.closest?.(BOX) && snap()
    for (const k of ['focus', 'blur'] as const) window.addEventListener(k, sync, cap)
    window.addEventListener('pointerdown', onDown, cap)
    window.addEventListener('keydown', (e) => isFg() && isAckKey(e) && snap(), cap)
    return () => (unsubs.forEach((u) => u()), ac.abort())
  }, [])
  const [{ m, u }, { session: s, bot, sessionId: sid }] = [ack, sender ?? {}]
  if (!fg || !sender || (bot?.unread && !u.has(`b:${bot.id}`))) return false
  if (s?.attention === 'unread' && !s.manualUnread && sid && !u.has(`s:${sid}`)) return false
  return sender.itemIds.every((k) => m.has(k) && (!byId[k]?.unread || m.get(k) === rev(byId[k]!)))
}
