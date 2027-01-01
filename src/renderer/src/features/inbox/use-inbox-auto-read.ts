import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { hostListed as hl } from '@renderer/app/host-sessions'
import { botKey as bk, hostOfSessionKey as x, sessionKeyForHost as sk } from '@renderer/lib/host'
import * as vis from '@renderer/lib/page-visibility'
import { useAgentInboxStore as ibx } from '@renderer/stores/agent-inbox'
import { useBotsStore as useBots } from '@renderer/stores/bots'
import { sessionListState as ls, useSessionsStore as useSess } from '@renderer/stores/sessions'
import { useViewStore as vw } from '@renderer/stores/view'
import { useInboxUiStore as ui } from './inbox-store'
import type { InboxSenderRow } from './senders-model'
const BOX = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const MENU = '[role="menu"],[role="menubar"],[role="listbox"],[role="dialog"],[role="alertdialog"]'
const NO = 'input,textarea,select,[data-sidebar-activity-view],.ui-as-side,.kettu-ab-panel'
const rev = (i: AgentInboxItem) => `${i.updatedAt}|${i.title}|${i.context ?? ''}|${i.times ?? 0}`
const st = (k: string, s = useSess.getState().byId, b = useBots.getState().byId) =>
  k[0] === 's' ? s[k.slice(2)]?.attention === 'unread' : !!b[k.slice(2)]?.unread
const rdy = (k: string, h: string | null, s = useSess.getState(), b = useBots.getState()) =>
  k[0] === 's' ? !!(ls(h) || (h ? hl(h) : s.loaded)) : !!(h ? b.loadedHosts[h] : b.loaded)
const snapAck = (s = useSess.getState().byId, b = useBots.getState().byId, o = Object.keys) => ({
  m: new Map(Object.values(ibx.getState().byId).map((i) => [i.id, rev(i)])),
  u: new Set(['s:', 'b:'].flatMap((p, j) => o(j ? b : s).map((k) => p + k)).filter((k) => st(k))),
})
const isFg = () => !vis.isPageHidden() && !vis.isWindowUnfocused() && document.hasFocus()
function okK(e: KeyboardEvent, t = e.target instanceof Element ? e.target : null): boolean {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || t?.closest(MENU)) return false
  if (t?.closest(BOX)) return !/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)
  const g = !(e.defaultPrevented || t?.closest(`${NO},.cm-editor`) || ui.getState().requestCardOpen)
  return g && /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !(t as HTMLElement)?.isContentEditable
}
export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [fg, sf] = useState(isFg)
  const byId = ibx((s) => s.byId)
  const [ack, setAck] = useState(snapAck)
  useEffect(() => {
    const [ac, lv, o, f] = [new AbortController(), new Set(), Object.keys, () => sf(isFg())]
    const [seen, snap] = [{ ...ibx.getState().loadedHosts }, () => (lv.clear(), setAck(snapAck()))]
    const fix = (a: typeof ack, t: string, fn?: (h: string | null) => unknown, m = a.m) => {
      const [s, u] = [ibx.getState(), new Set([...a.u].filter((k) => st(k)))]
      for (const i of fn ? Object.values(s.byId) : []) {
        const [h, b] = [s.hosts[i.id] ?? null, i.botId || (i.sender?.kind === 'bot' && i.sender.id)]
        if (lv.has(`i:${i.id}`) || !fn?.(h) || (t !== 'a' && !m.has(i.id))) continue
        if (t === 'a') m = (m === a.m ? new Map(m) : m).set(i.id, rev(i))
        for (const k of [t !== 'b' && `s:${sk(i.sessionId, h)}`, t !== 's' && b && `b:${bk(h, b)}`])
          if (k && st(k) && !lv.has(k) && rdy(k, h)) u.add(k)
      }
      return m !== a.m || u.size !== a.u.size || [...u].some((k) => !a.u.has(k)) ? { m, u } : a
    }
    const unsubs = [
      ...[vis.subscribePageVisibility, vis.subscribeWindowBlurred].map((fn) => fn(f)),
      useSess.subscribe(({ byId: n }, { byId: q, loaded: d }) => {
        const w = new Set([null, ...o(n).map(x)].filter((h) => ls(h) === 1 && !(h ? hl(h) : d)))
        for (const k in n) if (!w.has(x(k)) && st(`s:${k}`, n) && !st(`s:${k}`, q)) lv.add(`s:${k}`)
        setAck((a) => fix(a, 's', w.size ? (h) => w.has(h) : undefined))
      }),
      useBots.subscribe(({ byId: n, loadedHosts: l, loaded: d }, { byId: q, ...p }) => {
        const ok = (h: string | null) => !!(h ? l[h] && !p.loadedHosts[h] : d && !p.loaded)
        for (const k in n) if (n[k]?.unread && !q[k]?.unread && !ok(x(k))) lv.add(`b:${k}`)
        setAck((a) => fix(a, 'b', ok))
      }),
      vw.subscribe((s, p) => s.sidebarResetSeq !== p.sidebarResetSeq && isFg() && snap()),
      ui.subscribe(({ heldUnreadSenderKey: a }, p) => a && a !== p.heldUnreadSenderKey && snap()),
      ibx.subscribe(({ byId: n, supportsV2ByHost: v, ...s }, { byId: q, supportsV2ByHost: w }) => {
        const nh = o(s.loadedHosts).filter((h) => s.loadedHosts[h] && !seen[h] && (seen[h] = true))
        const [k, z] = !nh.length && v === w ? o(n).filter((c) => n[c] !== q[c]) : []
        if (k && !z && (!q[k] || (n[k]?.unread && rev(n[k]!) !== rev(q[k]!)))) lv.add(`i:${k}`)
        setAck((a) => fix(a, 'a', nh.length ? (h) => nh.includes(h || 'local') : undefined))
      }),
    ]
    const onDown = (e: Event) => isFg() && (e.target as Element | null)?.closest?.(BOX) && snap()
    for (const k of ['focus', 'blur']) window.addEventListener(k, f, { signal: ac.signal })
    window.addEventListener('pointerdown', onDown, { capture: true, signal: ac.signal })
    document.addEventListener('keydown', (e) => isFg() && okK(e) && snap(), { signal: ac.signal })
    return () => (unsubs.forEach((u) => u()), ac.abort())
  }, [])
  const [{ m, u }, { session: s, bot, sessionId: sid }] = [ack, sender ?? {}]
  if (!fg || !sender || (bot?.unread && !u.has(`b:${bot.id}`))) return false
  if (s?.attention === 'unread' && !s.manualUnread && sid && !u.has(`s:${sid}`)) return false
  return sender.itemIds.every((k) => m.has(k) && (!byId[k]?.unread || m.get(k) === rev(byId[k]!)))
}
