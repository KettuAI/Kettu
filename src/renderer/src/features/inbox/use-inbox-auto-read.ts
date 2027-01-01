import { useEffect, useState } from 'react'
import { botKey as bk, hostOfSessionKey as x, sessionKeyForHost as sk } from '@renderer/lib/host'
import * as g0 from '@renderer/lib/page-visibility'
import { inboxSync as sy, useAgentInboxStore as bx } from '@renderer/stores/agent-inbox'
import { useBotsStore as bt } from '@renderer/stores/bots'
import { sessionListState as ls, useSessionsStore as ss } from '@renderer/stores/sessions'
import { useViewStore as v } from '@renderer/stores/view'
import { useInboxUiStore as ui } from './inbox-store'
import type { InboxSenderRow } from './senders-model'
const [SR, BOX] = ['sidebarResetSeq', '.k-ib-sheet,.k-ib-panel,.k-oi-two,.k-oi-empty-wrap'] as const
const [o, MENU] = [Object.keys, '[role^=menu],[role=listbox],[role$=dialog]']
const NO = 'input,textarea,select,[data-sidebar-activity-view],.ui-as-side,.kettu-ab-panel'
const V = (i = bx.getState().byId[0]!) => [i.updatedAt, i.title, i.context, i.times].join('|')
const f0 = () => !g0.isPageHidden() && !g0.isWindowUnfocused() && document.hasFocus()
const L = (s = bt.getState()) => o(s.loaded ? { ...s.loadedHosts, '': 1 } : s.loadedHosts)
const mkM = () => Object.fromEntries(Object.values(bx.getState().byId).map((i) => [i.id, V(i)]))
const uB = (b = bt.getState().byId) => new Set(o(b).flatMap((k) => (b[k]?.unread ? `b:${k}` : [])))
const mkU = (s = ss.getState().byId) =>
  o(s).reduce((u, k) => (s[k]?.attention === 'unread' && u.add(`s:${k}`), u), uB())
const c0 = () => [mkM(), mkU(), Date.now(), new Set(o(bx.getState().loadedHosts))] as const
function okK(e: KeyboardEvent, t = e.target instanceof Element ? e.target : null): boolean {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || t?.closest(MENU)) return false
  if (t?.closest(BOX)) return !/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)
  const g = !(e.defaultPrevented || t?.closest(`${NO},.cm-editor`) || ui.getState().requestCardOpen)
  return g && /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !(t as HTMLElement)?.isContentEditable
}
export function useInboxAutoRead(r: InboxSenderRow | null | undefined): string | false {
  const [q] = useState(() => [f0(), bx.getState(), L(), ...c0()] as const)
  const [[fg, m, u, d, e], set] = useState(() => [q[0], q[3], q[4], q[1].byId, 1 + ':'] as const)
  useEffect(() => {
    const [ac, lv, H] = [new AbortController(), new Set(), new Set(q[2])]
    let [m0, u0, pu, t0, sn, e0] = [{ ...q[3] }, new Set(q[4]), q[4], q[5], new Set(q[6]), 1]
    const P = () => set([f0(), { ...m0 }, new Set(u0), bx.getState().byId, `${e0}:`])
    const R = () => (([m0, u0, t0, sn] = c0()), (pu = new Set(u0)), e0++, lv.clear(), P())
    const fx = (t = '', f: (h: string | null) => unknown, c = 0, s = bx.getState(), n = mkU()) => {
      for (const k of [...u0]) if (!n.has(k) && u0.delete(k)) c++
      for (const k of n) if ((t < 'b' || k[0] === t) && !pu.has(k) && !f(x(k.slice(2)))) lv.add(k)
      for (const i of Object.values(s.byId)) {
        const [h, b] = [s.hosts[i.id] ?? null, i.botId || (i.sender?.kind === 'bot' && i.sender.id)]
        if (lv.has(`i:${i.id}`) || !f(h) || (t !== 'a' && !(i.id in m0))) continue
        const ks = [t !== 'b' && `s:${sk(i.sessionId, h)}`, t !== 's' && b && `b:${bk(h, b)}`]
        const g = t !== 'a' || i.updatedAt < t0 + sy(h)
        if (!g && i.unread) [`i:${i.id}`, ...ks].forEach((k) => k && (c++, lv.add(k), u0.delete(k)))
        else if (t === 'a' && m0[i.id] !== V(i)) c += ((m0[i.id] = V(i)), ++e0)
        ks.forEach((k) => g && k && n.has(k) && !lv.has(k) && (u0.add(k), (c += ++e0)))
      }
      if ((pu = n) && c) P()
    }
    const B = (a = L().filter((h) => !H.has(h) && H.add(h))) => fx('b', (h) => a.includes(h ?? ''))
    const X = ({ byId: n, supportsV2ByHost: y, ...s } = bx.getState(), p = q[1], w = p.byId) => {
      const nh = o(s.loadedHosts).filter((h) => s.loadedHosts[h] && !sn.has(h) && sn.add(h))
      const [k, z] = !nh.length && y === p.supportsV2ByHost ? o(n).filter((c) => n[c] !== w[c]) : []
      if (k && !z && (!w[k] || (n[k]?.unread && V(n[k]) !== V(w[k])))) lv.add(`i:${k}`)
      fx('a', (h) => nh.includes(h || 'local'), +(n !== w || f0() !== q[0]))
    }
    const z = [bx.subscribe(X), g0.subscribePageVisibility(P), g0.subscribeWindowBlurred(P)]
    z.push((B(), ss.subscribe((_, p) => fx('s', (h) => ls(h) === 1 && !!(h || !p.loaded)))))
    z.push(v.subscribe((s, p) => s[SR].overview !== p[SR].overview && f0() && R()))
    z.push(ui.subscribe(({ heldUnreadSenderKey: k }, p) => k && k !== p.heldUnreadSenderKey && R()))
    const onDown = (e: Event) => f0() && (e.target as Element | null)?.closest?.(BOX) && R()
    for (const k of (X(), ['focus', 'blur'])) window.addEventListener(k, P, { signal: ac.signal })
    window.addEventListener('pointerdown', onDown, { capture: true, signal: ac.signal })
    document.addEventListener('keydown', (e) => f0() && okK(e) && R(), { signal: ac.signal })
    return z.push(bt.subscribe(() => B())) ? () => (z.forEach((f) => f()), ac.abort()) : void 0
  }, [q])
  if (!fg || !r || (r.bot?.unread && !u.has(`b:${r.bot.id}`))) return false
  const g = r.session?.attention !== 'unread' || r.session.manualUnread || u.has(`s:${r.sessionId}`)
  return !!g && r.itemIds.every((k) => m[k] && (!d[k]?.unread || m[k] === V(d[k]))) && e + r.key
}
