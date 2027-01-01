import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { hostListed, subscribeHostLists } from '@renderer/app/host-sessions'
import { botKey, hostOfSessionKey as hOf, sessionKeyForHost as sKey } from '@renderer/lib/host'
import * as vis from '@renderer/lib/page-visibility'
import { useAgentInboxStore as ibx } from '@renderer/stores/agent-inbox'
import { useBotsStore as useBots } from '@renderer/stores/bots'
import { useSessionsStore as useSess } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { useInboxUiStore as useUi } from './inbox-store'
import type { InboxSenderRow } from './senders-model'
const BOX = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const MENU = '[role="menu"],[role="menubar"],[role="listbox"],[role="dialog"],[role="alertdialog"]'
const SIDE = '[data-sidebar-activity-view],.ui-as-side,.kettu-ab-panel'
const rev = (i: AgentInboxItem) => `${i.updatedAt}|${i.title}|${i.context ?? ''}|${i.times ?? 0}`
const st = (k: string, s = useSess.getState().byId, b = useBots.getState().byId) =>
  k[0] === 's' ? s[k.slice(2)] && s[k.slice(2)]!.attention === 'unread' : b[k.slice(2)]?.unread
const rdy = (k: string, h = hOf(k.slice(2)), s = useSess.getState(), b = useBots.getState()) =>
  k[0] === 's' ? (h ? hostListed(h) : s.loaded) : !!(h ? b.loadedHosts[h] : b.loaded)
const snapAck = (s = useSess.getState().byId, b = useBots.getState().byId, o = Object.keys) => ({
  m: new Map(Object.values(ibx.getState().byId).map((i) => [i.id, rev(i)])),
  u: new Set(['s:', 'b:'].flatMap((p, j) => o(j ? b : s).map((k) => p + k)).filter((k) => st(k))),
})
const isFg = () => !vis.isPageHidden() && !vis.isWindowUnfocused() && document.hasFocus()
function okK(e: KeyboardEvent, t = e.target instanceof Element ? e.target : null): boolean {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || t?.closest(MENU)) return false
  if (/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)) return false
  const ed = t?.closest('input,textarea,select,.cm-editor') || (t as HTMLElement)?.isContentEditable
  const nav = /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !ed && !t?.closest(SIDE)
  return !!t?.closest(BOX) || (!e.defaultPrevented && nav && !useUi.getState().requestCardOpen)
}
export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [fg, setFg] = useState(isFg)
  const byId = ibx((s) => s.byId)
  const [ack, setAck] = useState(snapAck)
  useEffect(() => {
    const [ac, lv, f] = [new AbortController(), new Set<string>(), () => setFg(isFg())]
    const fix = (a: typeof ack, t: string, fn?: (h: string | null) => unknown, m = a.m) => {
      const [s, u] = [ibx.getState(), new Set([...a.u].filter((k) => st(k)))]
      for (const i of fn ? Object.values(s.byId) : []) {
        const h = s.hosts[i.id] ?? null
        if (lv.has(`i:${i.id}`) || !fn?.(h) || (t !== 'a' && !m.has(i.id))) continue
        if (t === 'a') m = (m === a.m ? new Map(m) : m).set(i.id, rev(i))
        const [sd, b] = [sKey(i.sessionId, h), i.botId || (i.sender?.kind === 'bot' && i.sender.id)]
        for (const k of [t !== 'b' && sd && `s:${sd}`, t !== 's' && b && `b:${botKey(h, b)}`])
          if (k && st(k) && !lv.has(k) && (rdy(k) || (t === 'a' && k[0] === 's'))) u.add(k)
      }
      return m !== a.m || u.size !== a.u.size || [...u].some((k) => !a.u.has(k)) ? { m, u } : a
    }
    const [seen, snap] = [{ ...ibx.getState().loadedHosts }, () => (lv.clear(), setAck(snapAck()))]
    const ov = (s: { sidebarResetSeq: { overview: number } }) => s.sidebarResetSeq.overview
    const hk = (s: { heldUnreadSenderKey: string | null }) => s.heldUnreadSenderKey
    const unsubs = [
      ...[vis.subscribePageVisibility, vis.subscribeWindowBlurred].map((fn) => fn(f)),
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
      ibx.subscribe((s, p) => {
        const nh = Object.keys(s.loadedHosts).filter((h) => !seen[h] && (seen[h] = true))
        const ch = !nh.length ? Object.keys(s.byId).filter((k) => s.byId[k] !== p.byId[k]) : []
        if (ch.length === 1 && s.supportsV2ByHost === p.supportsV2ByHost) lv.add(`i:${ch[0]}`)
        setAck((a) => fix(a, 'a', nh.length ? (h) => nh.includes(h || 'local') : undefined))
      }),
    ]
    const onDown = (e: Event) => isFg() && (e.target as Element | null)?.closest?.(BOX) && snap()
    for (const k of ['focus', 'blur'] as const) window.addEventListener(k, f, { signal: ac.signal })
    window.addEventListener('pointerdown', onDown, { capture: true, signal: ac.signal })
    document.addEventListener('keydown', (e) => isFg() && okK(e) && snap(), { signal: ac.signal })
    return () => (unsubs.forEach((u) => u()), ac.abort())
  }, [])
  const [{ m, u }, { session: s, bot, sessionId: sid }] = [ack, sender ?? {}]
  if (!fg || !sender || (bot?.unread && !u.has(`b:${bot.id}`))) return false
  if (s?.attention === 'unread' && !s.manualUnread && sid && !u.has(`s:${sid}`)) return false
  return sender.itemIds.every((k) => m.has(k) && (!byId[k]?.unread || m.get(k) === rev(byId[k]!)))
}
