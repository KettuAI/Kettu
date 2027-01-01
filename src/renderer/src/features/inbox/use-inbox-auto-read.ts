import { useEffect, useState } from 'react'
import { botKey as bk, hostOfSessionKey as x, sessionKeyForHost as sk } from '@renderer/lib/host'
import * as vis from '@renderer/lib/page-visibility'
import { inboxSync as sy, useAgentInboxStore as bx } from '@renderer/stores/agent-inbox'
import { useBotsStore as bt } from '@renderer/stores/bots'
import { sessionListState as ls, useSessionsStore as ss } from '@renderer/stores/sessions'
import { useViewStore as vw } from '@renderer/stores/view'
import { useInboxUiStore as ui } from './inbox-store'
import type { InboxSenderRow } from './senders-model'
const [o, BOX] = [Object.keys, '.k-ib-sheet,.k-ib-panel,.k-oi-two,.k-oi-empty-wrap']
const MENU = '[role^=menu],[role=listbox],[role$=dialog]'
const NO = 'input,textarea,select,[data-sidebar-activity-view],.ui-as-side,.kettu-ab-panel'
const rev = (i = bx.getState().byId[0]!) => [i.updatedAt, i.title, i.context, i.times].join('|')
const isFg = () => !vis.isPageHidden() && !vis.isWindowUnfocused() && document.hasFocus()
const bdy = (h: string | null, s = bt.getState()) => s.loadedHosts[h ?? ''] || (!h && s.loaded)
const mkM = () => new Map(Object.values(bx.getState().byId).map((i) => [i.id, rev(i)]))
const uB = (b = bt.getState().byId) => new Set(o(b).flatMap((k) => (b[k]?.unread ? `b:${k}` : [])))
const mkU = (s = ss.getState().byId) =>
  o(s).reduce((u, k) => (s[k]?.attention === 'unread' && u.add(`s:${k}`), u), uB())
const c0 = () => [mkM(), mkU(), Date.now(), sy()[0], new Set(o(bx.getState().loadedHosts))] as const
function okK(e: KeyboardEvent, t = e.target instanceof Element ? e.target : null): boolean {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || t?.closest(MENU)) return false
  if (t?.closest(BOX)) return !/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)
  const g = !(e.defaultPrevented || t?.closest(`${NO},.cm-editor`) || ui.getState().requestCardOpen)
  return g && /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !(t as HTMLElement)?.isContentEditable
}
export function useInboxAutoRead(r: InboxSenderRow | null | undefined): boolean {
  const [[fg, m, u, d], set] = useState(() => [isFg(), mkM(), mkU(), bx.getState().byId] as const)
  useEffect(() => {
    const [ac, lv] = [new AbortController(), new Set<string>()]
    let [[m0, u0, t0, ms, sn], pu] = [c0(), mkU()]
    const pub = () => set([isFg(), new Map(m0), new Set(u0), bx.getState().byId])
    const rs = () => (([m0, u0, t0, ms, sn] = c0()), (pu = new Set(u0)), lv.clear(), pub())
    const fx = (t = '', f: (h: string | null) => unknown, c = 0, s = bx.getState(), n = mkU()) => {
      for (const k of [...u0]) if (!n.has(k) && u0.delete(k)) c++
      for (const k of n) if (k[0] === t && !pu.has(k) && !f(x(k.slice(2)))) lv.add(k)
      for (const i of Object.values(s.byId)) {
        const [h, b] = [s.hosts[i.id] ?? null, i.botId || (i.sender?.kind === 'bot' && i.sender.id)]
        if (lv.has(`i:${i.id}`) || !f(h) || (t !== 'a' && !m0.has(i.id))) continue
        const q = [t !== 'b' && `s:${sk(i.sessionId, h)}`, t !== 's' && b && `b:${bk(h, b)}`]
        const g = t !== 'a' || i.updatedAt < t0 + sy(h)[1] + +(sy(h)[0] > 0 && sy(h)[0] < ms)
        if (!g && i.unread) [`i:${i.id}`, ...q].forEach((k) => k && (c++, lv.add(k), u0.delete(k)))
        else if (t === 'a' && m0.get(i.id) !== rev(i)) c += m0.set(i.id, rev(i)) ? 1 : 0
        q.forEach((k) => g && k && n.has(k) && !lv.has(k) && (c++, u0.add(k)))
      }
      if ((pu = n) && c) pub()
    }
    const us = [
      ...[vis.subscribePageVisibility, vis.subscribeWindowBlurred].map((fn) => fn(pub)),
      ss.subscribe((_, p) => fx('s', (h) => ls(h) === 1 && !!(h || !p.loaded))),
      bt.subscribe((s, p) => fx('b', (h) => bdy(h, s) && !bdy(h, p))),
      vw.subscribe((s, p) => s.sidebarResetSeq !== p.sidebarResetSeq && isFg() && rs()),
      ui.subscribe(({ heldUnreadSenderKey: k }, p) => k && k !== p.heldUnreadSenderKey && rs()),
      bx.subscribe(({ byId: n, supportsV2ByHost: v, ...s }, { byId: p, supportsV2ByHost: w }) => {
        const nh = o(s.loadedHosts).filter((h) => s.loadedHosts[h] && !sn.has(h) && sn.add(h))
        const [k, z] = !nh.length && v === w ? o(n).filter((c) => n[c] !== p[c]) : []
        if (k && !z && (!p[k] || (n[k]?.unread && rev(n[k]!) !== rev(p[k]!)))) lv.add(`i:${k}`)
        fx('a', (h) => nh.includes(h || 'local'), +(n !== p))
      }),
    ]
    const onDown = (e: Event) => isFg() && (e.target as Element | null)?.closest?.(BOX) && rs()
    for (const k of ['focus', 'blur']) window.addEventListener(k, pub, { signal: ac.signal })
    window.addEventListener('pointerdown', onDown, { capture: true, signal: ac.signal })
    document.addEventListener('keydown', (e) => isFg() && okK(e) && rs(), { signal: ac.signal })
    return () => (us.forEach((fn) => fn()), ac.abort())
  }, [])
  if (!fg || !r || (r.bot?.unread && !u.has(`b:${r.bot.id}`))) return false
  const g = r.session?.attention !== 'unread' || r.session.manualUnread || u.has(`s:${r.sessionId}`)
  return !!g && r.itemIds.every((k) => m.has(k) && (!d[k]?.unread || m.get(k) === rev(d[k]!)))
}
