// 外部浏览器（Chrome 144+ 原生直连）隔离世界覆盖层脚本：
// 在受控标签页中注入全屏锁屏护盾、狐狸橙边缘光、原地拦截气泡与底部控制胶囊，
// 通过同步注入通行门与心跳看门狗，严格保证同一时刻只有智能体或用户一方可操作网页。

import type { SurfaceControl } from '@shared/control'

export const EXTERNAL_CONTROL_BINDING = '__kettuExternalControl'
export const EXTERNAL_ISOLATED_WORLD = 'kettu-external-control'

/** 直连覆盖层宿主元素固定 ID，供点击遮挡检测自动跳过。 */
export const EXTERNAL_OVERLAY_HOST_ID = '__kettu_ext_overlay_host__'

/** Fixed DOM host ID used by the browser extension overlay; detected for main-process arbitration. */
export const EXTENSION_OVERLAY_HOST_ID = '__kettu-ext-overlay-root'

/** 护盾心跳租约超时毫秒数：若连接异常断开或桌面端退出，超时自动自毁护盾避免页面卡死。 */
export const EXTERNAL_HEARTBEAT_TTL_MS = 4_500

export interface ExternalOverlayState {
  kind: SurfaceControl['kind']
  agentName: string
  reason?: string | null
  locale?: string | null
  theme?: 'light' | 'dark' | null
}

/**
 * 生成在 CDP 隔离世界中执行的自包含脚本，用于挂载/更新边缘光、全屏输入护盾、
 * 原地拦截气泡与底部控制胶囊。
 */
export function buildExternalOverlayScript(state: ExternalOverlayState): string {
  const payload = JSON.stringify(state)
  return `(() => {
    const nextState = ${payload};
    const HOST_ID = ${JSON.stringify(EXTERNAL_OVERLAY_HOST_ID)};
    const PEER_HOST_ID = ${JSON.stringify(EXTENSION_OVERLAY_HOST_ID)};
    const BINDING = ${JSON.stringify(EXTERNAL_CONTROL_BINDING)};
    const HEARTBEAT_TTL_MS = ${EXTERNAL_HEARTBEAT_TTL_MS};
    const BUBBLE_MS = 2600;
    const NUDGE_THROTTLE_MS = 450;
    const CONFLICT_THROTTLE_MS = 1000;

    if (!globalThis.__kettuExternalOverlayInit) {
      globalThis.__kettuExternalOverlayInit = true;
      let current = { kind: 'idle', agentName: 'Kettu Agent', reason: '', locale: '', theme: null };
      let injectingDepth = 0;
      let lastHeartbeat = Date.now();
      let watchdogTimer = null;
      let bubbleTimer = null;
      let nudgeTimer = null;
      let lastWheelNudge = 0;
      let lastKeyNudge = 0;
      let bubbleVisible = false;
      let lastConflictNode = null;
      let lastConflictReportAt = 0;

      const refs = {
        host: null,
        shadow: null,
        root: null,
        light: null,
        shield: null,
        bubble: null,
        pill: null,
        text: null,
        btn: null,
      };

      const send = (type, extra) => {
        try {
          const fn = globalThis[BINDING];
          if (typeof fn === 'function') {
            fn(JSON.stringify(extra ? { type, ...extra } : { type }));
          }
        } catch {}
      };

      let reportedVisible = false;
      const reportTabVisible = () => {
        if (reportedVisible) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          reportedVisible = true;
          send('tab-visible');
        }
      };
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', reportTabVisible);
      }
      reportTabVisible();

      const checkPeerOverlayConflict = () => {
        const peer = document.getElementById(PEER_HOST_ID);
        if (!peer) {
          lastConflictNode = null;
          return;
        }
        const now = Date.now();
        if (peer === lastConflictNode && now - lastConflictReportAt < CONFLICT_THROTTLE_MS) {
          return;
        }
        lastConflictNode = peer;
        lastConflictReportAt = now;
        // Never remove the peer overlay DOM node directly: report via the isolated-world binding
        // so the main process verifies real ownership and cleanly detaches any conflicting peer.
        send('overlay-conflict', { conflictingHostId: PEER_HOST_ID });
      };

      const isZhLocale = () => {
        const lang = String(current.locale || navigator.language || '').toLowerCase();
        return lang.startsWith('zh');
      };

      const copy = () => {
        const name = current.agentName || 'Kettu Agent';
        if (isZhLocale()) {
          return {
            usingSuffix: ' 正在操作此标签',
            takeOver: '接管',
            youPrefix: '你已接管',
            waitingSuffix: ' · ' + name + ' 正在等待',
            handBack: '交还',
            asksFallback: name + ' 需要你完成这一步',
            done: '完成',
            bubbleTitle: name + ' 正在操作此标签',
            bubbleHint: '页面已锁定，点「接管」后再操作',
          };
        }
        return {
          usingSuffix: ' is using this tab',
          takeOver: 'Take over',
          youPrefix: 'You took over',
          waitingSuffix: ' · ' + name + ' is waiting',
          handBack: 'Hand back',
          asksFallback: name + ' asked you to finish this step',
          done: 'Done',
          bubbleTitle: name + ' is using this tab',
          bubbleHint: 'Input is locked · Take over to interact',
        };
      };

      const isLocked = () => current.kind === 'agent' && injectingDepth === 0;

      const syncShield = () => {
        if (!refs.shield) return;
        refs.shield.setAttribute('data-active', current.kind === 'agent' ? 'true' : 'false');
        refs.shield.setAttribute('data-pass', injectingDepth > 0 ? 'true' : 'false');
      };

      const hideBubble = () => {
        bubbleVisible = false;
        if (bubbleTimer) {
          clearTimeout(bubbleTimer);
          bubbleTimer = null;
        }
        if (refs.bubble) refs.bubble.setAttribute('data-visible', 'false');
      };

      const nudgePill = () => {
        if (!refs.pill || current.kind !== 'agent') return;
        refs.pill.setAttribute('data-nudge', 'false');
        void refs.pill.offsetWidth;
        refs.pill.setAttribute('data-nudge', 'true');
        if (nudgeTimer) clearTimeout(nudgeTimer);
        nudgeTimer = setTimeout(() => {
          nudgeTimer = null;
          if (refs.pill) refs.pill.setAttribute('data-nudge', 'false');
        }, 860);
      };

      const spawnClickRipple = (clientX, clientY) => {
        if (!refs.root) return;
        const ripple = document.createElement('span');
        ripple.className = 'k-click';
        ripple.style.left = clientX + 'px';
        ripple.style.top = clientY + 'px';
        ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
        setTimeout(() => {
          if (ripple.isConnected) ripple.remove();
        }, 500);
        refs.root.appendChild(ripple);
      };

      const stopWatchdog = () => {
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      };

      const destroyOverlay = () => {
        stopWatchdog();
        hideBubble();
        injectingDepth = 0;
        lastConflictNode = null;
        lastConflictReportAt = 0;
        current = { ...current, kind: 'idle' };
        const existing = document.getElementById(HOST_ID);
        if (existing) existing.remove();
        refs.host = null;
        refs.shadow = null;
        refs.root = null;
        refs.light = null;
        refs.shield = null;
        refs.bubble = null;
        refs.pill = null;
        refs.text = null;
        refs.btn = null;
      };

      const startWatchdog = () => {
        lastHeartbeat = Date.now();
        if (watchdogTimer) return;
        watchdogTimer = setInterval(() => {
          if (current.kind !== 'agent') {
            stopWatchdog();
            return;
          }
          if (Date.now() - lastHeartbeat > HEARTBEAT_TTL_MS) {
            destroyOverlay();
          }
        }, 1000);
      };

      const triggerTakeOver = () => {
        hideBubble();
        // 乐观切入用户接管态并立即撤掉护盾，确保零延迟解锁且不锁死页面。
        current = { ...current, kind: 'you' };
        render(current);
        send('take-over');
      };

      const showBubble = (clientX, clientY) => {
        ensureRoot();
        if (!refs.bubble || current.kind !== 'agent') return;
        const c = copy();
        refs.bubble.textContent = '';
        const textBox = document.createElement('span');
        textBox.className = 'k-bubble-text';
        const title = document.createElement('b');
        title.textContent = c.bubbleTitle;
        const hint = document.createElement('span');
        hint.textContent = c.bubbleHint;
        textBox.append(title, hint);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'k-btn k-btn--ink';
        btn.textContent = c.takeOver;
        btn.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); });
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          triggerTakeOver();
        });

        refs.bubble.append(textBox, btn);
        refs.bubble.setAttribute('data-visible', 'false');
        void refs.bubble.offsetWidth;
        refs.bubble.setAttribute('data-visible', 'true');
        bubbleVisible = true;

        const edgePad = 12;
        const gap = 14;
        const tipInset = 18;
        const vw = window.innerWidth || document.documentElement.clientWidth || 800;
        const vh = window.innerHeight || document.documentElement.clientHeight || 600;
        const halfW = (refs.bubble.offsetWidth || 240) / 2;
        const h = refs.bubble.offsetHeight || 50;
        const clampedX = Math.min(Math.max(clientX, halfW + edgePad), Math.max(halfW + edgePad, vw - halfW - edgePad));
        const maxTip = Math.max(0, halfW - tipInset);
        const tip = Math.min(maxTip, Math.max(-maxTip, clientX - clampedX));
        const below = clientY < h + gap + edgePad;
        const top = below
          ? Math.min(vh - h - edgePad, clientY + gap)
          : Math.max(edgePad, clientY - h - gap);
        refs.bubble.style.left = clampedX + 'px';
        refs.bubble.style.top = top + 'px';
        refs.bubble.style.setProperty('--k-tip', tip + 'px');
        refs.bubble.setAttribute('data-below', below ? 'true' : 'false');
        spawnClickRipple(clientX, clientY);

        if (bubbleTimer) clearTimeout(bubbleTimer);
        bubbleTimer = setTimeout(() => {
          hideBubble();
        }, BUBBLE_MS);
      };

      const ensureRoot = () => {
        if (refs.host && refs.host.isConnected && refs.shadow) return refs.shadow;
        const stale = document.getElementById(HOST_ID);
        if (stale) stale.remove();

        const host = document.createElement('div');
        host.id = HOST_ID;
        host.dataset.kettuOverlay = '1';
        host.setAttribute('aria-hidden', 'true');
        host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;contain:layout style;';
        const shadow = host.attachShadow({ mode: 'closed' });
        const style = document.createElement('style');
        style.textContent = \`
          :host {
            all: initial;
            color-scheme: light;
            --k-hairline: 1px;
            --k-surface: #ffffff;
            --k-subtle: #f4f4f5;
            --k-subtle-hover: #e7e7e8;
            --k-border: rgb(0 0 0 / 10%);
            --k-border-strong: rgb(0 0 0 / 16%);
            --k-text: #383838;
            --k-text-secondary: #5c5c5c;
            --k-ink: #1f1f1f;
            --k-ink-hover: #3c3c3c;
            --k-on-ink: #ffffff;
            --k-fox: #f2581b;
            --k-fox-ink: #b33f0e;
            --k-fox-halo: rgb(242 88 27 / 14%);
            --k-fox-ring: rgb(242 88 27 / 24%);
            --k-you: #0ea5e9;
            --k-you-halo: rgb(14 165 233 / 14%);
            --k-amber: #b45309;
            --k-amber-halo: rgb(245 158 11 / 18%);
            --k-amber-hover: rgb(245 158 11 / 26%);
            --k-amber-edge: rgb(245 158 11 / 35%);
            --k-focus: rgb(0 96 226 / 50%);
            --k-light-1: #ff5a1f;
            --k-light-2: #ffad33;
            --k-light-3: #ff4d79;
            --k-light-4: #ff8a4c;
            --k-light-glow: 0.62;
            --k-light-core: 0.42;
            --k-pill-shadow:
              0 0 0 var(--k-hairline) var(--k-border-strong),
              0 6px 16px -6px rgb(0 0 0 / 16%),
              0 2px 4px -1px rgb(0 0 0 / 6%);
            --k-pill-shadow-asks:
              0 0 0 var(--k-hairline) var(--k-amber-edge),
              0 6px 16px -6px rgb(0 0 0 / 16%),
              0 2px 4px -1px rgb(0 0 0 / 6%);
            --k-bubble-shadow:
              0 0 0 var(--k-hairline) var(--k-border-strong),
              0 10px 26px -8px rgb(0 0 0 / 18%),
              0 2px 6px -1px rgb(0 0 0 / 6%);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
            -webkit-font-smoothing: antialiased;
          }
          @media (min-resolution: 2dppx) {
            :host { --k-hairline: 0.5px; }
          }
          :host([data-theme="dark"]) {
            color-scheme: dark;
            --k-surface: #212124;
            --k-subtle: #2a2a2d;
            --k-subtle-hover: #353538;
            --k-border: rgb(255 255 255 / 12%);
            --k-border-strong: rgb(255 255 255 / 18%);
            --k-text: #d0d0d0;
            --k-text-secondary: #ababad;
            --k-ink: #e6e6e7;
            --k-ink-hover: #cbcbcd;
            --k-on-ink: #212124;
            --k-fox: #ff6a2b;
            --k-fox-ink: #ffa47a;
            --k-fox-halo: rgb(255 106 43 / 16%);
            --k-fox-ring: rgb(255 106 43 / 28%);
            --k-you: #38bdf8;
            --k-you-halo: rgb(56 189 248 / 16%);
            --k-amber: #fbbf24;
            --k-amber-halo: rgb(245 158 11 / 18%);
            --k-amber-hover: rgb(245 158 11 / 26%);
            --k-amber-edge: rgb(245 158 11 / 35%);
            --k-focus: rgb(91 154 255 / 55%);
            --k-light-1: #ff6a2b;
            --k-light-2: #ffc24d;
            --k-light-3: #ff6b93;
            --k-light-4: #ff9a5c;
            --k-light-glow: 0.78;
            --k-light-core: 0.56;
            --k-pill-shadow:
              inset 0 var(--k-hairline) 0 rgb(255 255 255 / 7%),
              0 0 0 var(--k-hairline) var(--k-border-strong),
              0 8px 18px -6px rgb(0 0 0 / 56%),
              0 2px 4px rgb(0 0 0 / 32%);
            --k-pill-shadow-asks:
              inset 0 var(--k-hairline) 0 rgb(255 255 255 / 7%),
              0 0 0 var(--k-hairline) var(--k-amber-edge),
              0 8px 18px -6px rgb(0 0 0 / 56%),
              0 2px 4px rgb(0 0 0 / 32%);
            --k-bubble-shadow:
              inset 0 var(--k-hairline) 0 rgb(255 255 255 / 7%),
              0 0 0 var(--k-hairline) var(--k-border-strong),
              0 12px 28px -8px rgb(0 0 0 / 60%),
              0 2px 6px rgb(0 0 0 / 36%);
          }
          @media (prefers-color-scheme: dark) {
            :host(:not([data-theme="light"])) {
              color-scheme: dark;
              --k-surface: #212124;
              --k-subtle: #2a2a2d;
              --k-subtle-hover: #353538;
              --k-border: rgb(255 255 255 / 12%);
              --k-border-strong: rgb(255 255 255 / 18%);
              --k-text: #d0d0d0;
              --k-text-secondary: #ababad;
              --k-ink: #e6e6e7;
              --k-ink-hover: #cbcbcd;
              --k-on-ink: #212124;
              --k-fox: #ff6a2b;
              --k-fox-ink: #ffa47a;
              --k-fox-halo: rgb(255 106 43 / 16%);
              --k-fox-ring: rgb(255 106 43 / 28%);
              --k-you: #38bdf8;
              --k-you-halo: rgb(56 189 248 / 16%);
              --k-amber: #fbbf24;
              --k-amber-halo: rgb(245 158 11 / 18%);
              --k-amber-hover: rgb(245 158 11 / 26%);
              --k-amber-edge: rgb(245 158 11 / 35%);
              --k-focus: rgb(91 154 255 / 55%);
              --k-light-1: #ff6a2b;
              --k-light-2: #ffc24d;
              --k-light-3: #ff6b93;
              --k-light-4: #ff9a5c;
              --k-light-glow: 0.78;
              --k-light-core: 0.56;
              --k-pill-shadow:
                inset 0 var(--k-hairline) 0 rgb(255 255 255 / 7%),
                0 0 0 var(--k-hairline) var(--k-border-strong),
                0 8px 18px -6px rgb(0 0 0 / 56%),
                0 2px 4px rgb(0 0 0 / 32%);
              --k-pill-shadow-asks:
                inset 0 var(--k-hairline) 0 rgb(255 255 255 / 7%),
                0 0 0 var(--k-hairline) var(--k-amber-edge),
                0 8px 18px -6px rgb(0 0 0 / 56%),
                0 2px 4px rgb(0 0 0 / 32%);
              --k-bubble-shadow:
                inset 0 var(--k-hairline) 0 rgb(255 255 255 / 7%),
                0 0 0 var(--k-hairline) var(--k-border-strong),
                0 12px 28px -8px rgb(0 0 0 / 60%),
                0 2px 6px rgb(0 0 0 / 36%);
            }
          }
          .k-light {
            position: fixed; inset: 0; pointer-events: none; overflow: hidden; z-index: 1;
            transition: opacity 320ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          .k-light[data-off="true"] { opacity: 0; }
          .k-ring {
            position: absolute; inset: 0;
            border: var(--w, 10px) solid transparent;
            -webkit-mask: linear-gradient(#000 0 0) padding-box, linear-gradient(#000 0 0);
            -webkit-mask-composite: xor;
            mask: linear-gradient(#000 0 0) padding-box, linear-gradient(#000 0 0);
            mask-composite: exclude;
          }
          .k-spin {
            position: absolute; top: 50%; left: 50%; width: 240vmax; height: 240vmax;
            translate: -50% -50%;
            background: conic-gradient(var(--k-light-1), var(--k-light-2) 25%, var(--k-light-3) 50%, var(--k-light-4) 75%, var(--k-light-1));
            animation: k-turn 14s linear infinite;
          }
          .k-glow { --w: 10px; opacity: var(--k-light-glow); filter: blur(12px); }
          .k-core { --w: 3.2px; opacity: var(--k-light-core); filter: blur(2.5px); }
          .k-rim  { --w: 1.5px; opacity: 0.55; }
          @keyframes k-turn { to { rotate: 1turn; } }
          .k-shield {
            position: fixed; inset: 0; z-index: 2;
            display: none; pointer-events: none; background: transparent;
            touch-action: none; user-select: none; -webkit-user-select: none;
          }
          .k-shield[data-active="true"] {
            display: block; pointer-events: auto; cursor: not-allowed;
          }
          .k-shield[data-pass="true"] {
            pointer-events: none !important; cursor: default;
          }
          .k-click {
            position: fixed; z-index: 3; width: 26px; height: 26px;
            margin: -13px 0 0 -13px; border-radius: 50%;
            background: var(--k-fox-halo);
            box-shadow: inset 0 0 0 1.5px var(--k-fox);
            pointer-events: none;
            animation: k-click 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
          }
          @keyframes k-click {
            from { transform: scale(0.4); opacity: 1; }
            to { transform: scale(1.2); opacity: 0; }
          }
          .k-bubble {
            position: fixed; z-index: 3; transform: translateX(-50%);
            display: none; align-items: center; gap: 12px;
            padding: 8px 8px 8px 12px; border-radius: 12px;
            background: var(--k-surface); color: var(--k-text-secondary);
            box-shadow: var(--k-bubble-shadow);
            pointer-events: auto; user-select: none; max-width: min(320px, calc(100vw - 24px));
          }
          .k-bubble[data-visible="true"] {
            display: inline-flex;
            animation: k-bubble-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
          }
          .k-bubble::after {
            content: '';
            position: absolute;
            left: calc(50% + var(--k-tip, 0px));
            bottom: calc(-5px - var(--k-hairline));
            width: 10px; height: 10px;
            box-sizing: border-box;
            translate: -50% 0;
            rotate: 45deg;
            border-right: var(--k-hairline) solid var(--k-border-strong);
            border-bottom: var(--k-hairline) solid var(--k-border-strong);
            border-bottom-right-radius: 2px;
            background: var(--k-surface);
            pointer-events: none;
          }
          .k-bubble[data-below="true"]::after {
            top: calc(-5px - var(--k-hairline));
            bottom: auto;
            border-top: var(--k-hairline) solid var(--k-border-strong);
            border-right: 0;
            border-bottom: 0;
            border-left: var(--k-hairline) solid var(--k-border-strong);
            border-top-left-radius: 2px;
            border-bottom-right-radius: 0;
          }
          @keyframes k-bubble-in {
            from { opacity: 0; filter: blur(4px); transform: translateX(-50%) translateY(6px) scale(0.97); }
            to { opacity: 1; filter: blur(0); transform: translateX(-50%) translateY(0) scale(1); }
          }
          .k-bubble-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
          .k-bubble-text b {
            font-size: 12px; font-weight: 500; line-height: 17px; color: var(--k-text);
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          }
          .k-bubble-text span {
            font-size: 11.5px; font-weight: 400; line-height: 16px; color: var(--k-text-secondary);
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          }
          .k-pill-dock {
            position: fixed; left: 50%; bottom: 18px; translate: -50% 0; z-index: 4;
            max-width: calc(100vw - 32px);
            pointer-events: auto;
          }
          .k-pill {
            display: inline-flex; align-items: center; gap: 8px;
            height: 36px; max-width: 100%; padding: 0 5px 0 7px; border-radius: 12px;
            background: var(--k-surface); color: var(--k-text-secondary);
            box-shadow: var(--k-pill-shadow);
            font-size: 12px; line-height: 18px;
            white-space: nowrap; user-select: none;
            animation: k-pill-in 280ms cubic-bezier(0.22, 1, 0.36, 1) both;
          }
          .k-pill[data-kind="asks"] { box-shadow: var(--k-pill-shadow-asks); }
          .k-pill[data-nudge="true"] { animation: k-nudge 460ms cubic-bezier(0.22, 1, 0.36, 1); }
          .k-pill[data-nudge="true"] .k-btn { animation: k-flash 850ms cubic-bezier(0.22, 1, 0.36, 1); }
          @keyframes k-pill-in {
            from { opacity: 0; transform: translateY(10px) scale(0.97); }
            to { opacity: 1; transform: translateY(0) scale(1); }
          }
          @keyframes k-nudge {
            30% { transform: translateY(-3px) scale(1.03); }
          }
          @keyframes k-flash {
            0%, 35% {
              background: var(--k-fox-halo);
              box-shadow: inset 0 0 0 var(--k-hairline) var(--k-fox), 0 0 0 2px var(--k-fox-ring);
              color: var(--k-fox-ink);
            }
          }
          .k-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
          .k-pill b { font-weight: 500; color: var(--k-text); }
          .k-badge {
            display: grid; flex: none; place-items: center;
            width: 22px; height: 22px; border-radius: 7px;
            background: var(--k-fox-halo);
          }
          .k-pill[data-kind="you"] .k-badge { background: var(--k-you-halo); }
          .k-pill[data-kind="asks"] .k-badge {
            background: var(--k-amber-halo);
            box-shadow: inset 0 0 0 var(--k-hairline) var(--k-amber-edge);
          }
          .k-dot {
            width: 7px; height: 7px; border-radius: 50%; flex: none;
            background: var(--k-fox);
          }
          .k-pill[data-kind="you"] .k-dot { background: var(--k-you); }
          .k-pill[data-kind="asks"] .k-dot { background: var(--k-amber); }
          .k-btn {
            display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 5px;
            border: 0; border-radius: 7px; height: 26px; padding: 0 10px;
            font: inherit; font-size: 12px; font-weight: 500; line-height: 1;
            cursor: pointer; outline: none;
            background: var(--k-subtle); color: var(--k-text);
            box-shadow: inset 0 0 0 var(--k-hairline) var(--k-border);
            transition:
              background-color 150ms cubic-bezier(0.2, 0.8, 0.2, 1),
              color 150ms cubic-bezier(0.2, 0.8, 0.2, 1),
              box-shadow 150ms cubic-bezier(0.2, 0.8, 0.2, 1),
              transform 60ms cubic-bezier(0.2, 0.8, 0.2, 1);
          }
          .k-btn:hover:not(:disabled) {
            background: var(--k-subtle-hover);
            box-shadow: inset 0 0 0 var(--k-hairline) var(--k-border-strong);
          }
          .k-btn:active:not(:disabled) { transform: scale(0.97); }
          .k-btn:focus-visible { outline: 1.5px solid var(--k-focus); outline-offset: 1px; }
          .k-btn:disabled { opacity: 0.4; pointer-events: none; }
          .k-btn--ink { background: var(--k-ink); color: var(--k-on-ink); box-shadow: none; }
          .k-btn--ink:hover:not(:disabled) { background: var(--k-ink-hover); box-shadow: none; }
          .k-btn--amber {
            background: var(--k-amber-halo); color: var(--k-amber);
            box-shadow: inset 0 0 0 var(--k-hairline) var(--k-amber-edge);
          }
          .k-btn--amber:hover:not(:disabled) {
            background: var(--k-amber-hover);
            box-shadow: inset 0 0 0 var(--k-hairline) var(--k-amber-edge);
          }
          @media (prefers-reduced-motion: reduce) {
            .k-spin, .k-pill, .k-pill .k-btn, .k-bubble { animation: none !important; }
            .k-light, .k-btn { transition: none !important; }
            .k-btn:active:not(:disabled) { transform: none !important; }
            .k-click { display: none; }
          }
        \`;
        shadow.appendChild(style);
        const root = document.createElement('div');
        root.innerHTML = \`
          <div class="k-light" data-off="false">
            <div class="k-ring k-glow"><div class="k-spin"></div></div>
            <div class="k-ring k-core"><div class="k-spin"></div></div>
            <div class="k-ring k-rim"><div class="k-spin"></div></div>
          </div>
          <div class="k-shield"></div>
          <div class="k-bubble" role="status"></div>
          <div class="k-pill-dock">
            <div class="k-pill" data-kind="agent">
              <span class="k-badge"><span class="k-dot"></span></span>
              <span class="k-text"></span>
              <button type="button" class="k-btn"></button>
            </div>
          </div>
        \`;
        shadow.appendChild(root);

        const light = shadow.querySelector('.k-light');
        const shield = shadow.querySelector('.k-shield');
        const bubble = shadow.querySelector('.k-bubble');
        const pill = shadow.querySelector('.k-pill');
        const text = shadow.querySelector('.k-text');
        const btn = shadow.querySelector('.k-btn');

        const onShieldPoint = (ev) => {
          if (!isLocked()) return;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          if (ev.type === 'pointerdown' || ev.type === 'contextmenu') {
            const x = typeof ev.clientX === 'number' ? ev.clientX : (window.innerWidth || 800) / 2;
            const y = typeof ev.clientY === 'number' ? ev.clientY : (window.innerHeight || 600) / 2;
            showBubble(x, y);
            nudgePill();
          } else if (ev.type === 'touchstart' && ev.touches && ev.touches[0]) {
            showBubble(ev.touches[0].clientX, ev.touches[0].clientY);
            nudgePill();
          }
        };
        const onShieldWheel = (ev) => {
          if (!isLocked()) return;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          const now = Date.now();
          if (now - lastWheelNudge >= NUDGE_THROTTLE_MS) {
            lastWheelNudge = now;
            nudgePill();
          }
        };
        for (const evt of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'dragstart', 'selectstart', 'touchstart', 'touchmove']) {
          shield.addEventListener(evt, onShieldPoint, { passive: false });
        }
        shield.addEventListener('wheel', onShieldWheel, { passive: false });

        (document.documentElement || document.body).appendChild(host);
        refs.host = host;
        refs.shadow = shadow;
        refs.root = root;
        refs.light = light;
        refs.shield = shield;
        refs.bubble = bubble;
        refs.pill = pill;
        refs.text = text;
        refs.btn = btn;
        return shadow;
      };

      const render = (state) => {
        const prevKind = current.kind;
        current = state ? { ...current, ...state } : current;
        if (current.kind === 'idle') {
          destroyOverlay();
          return;
        }
        ensureRoot();
        checkPeerOverlayConflict();
        if (!refs.host || !refs.light || !refs.pill || !refs.text || !refs.btn) return;
        if (current.theme === 'light' || current.theme === 'dark') {
          refs.host.setAttribute('data-theme', current.theme);
        } else {
          refs.host.removeAttribute('data-theme');
        }

        if (current.kind === 'agent') {
          startWatchdog();
          if (prevKind !== 'agent') {
            try {
              const active = document.activeElement;
              if (
                active &&
                active !== refs.host &&
                active !== document.body &&
                active !== document.documentElement &&
                typeof active.blur === 'function'
              ) {
                active.blur();
              }
            } catch {}
          }
        } else {
          stopWatchdog();
          hideBubble();
        }

        syncShield();
        refs.pill.setAttribute('data-kind', current.kind);
        refs.light.setAttribute('data-off', current.kind === 'agent' ? 'false' : 'true');

        const c = copy();
        if (current.kind === 'agent') {
          refs.text.textContent = '';
          const b = document.createElement('b');
          b.textContent = current.agentName || 'Kettu Agent';
          refs.text.appendChild(b);
          refs.text.appendChild(document.createTextNode(c.usingSuffix));
          refs.btn.className = 'k-btn';
          refs.btn.textContent = c.takeOver;
          refs.btn.onclick = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            triggerTakeOver();
          };
        } else if (current.kind === 'you') {
          refs.text.textContent = '';
          const b = document.createElement('b');
          b.textContent = c.youPrefix;
          refs.text.appendChild(b);
          refs.text.appendChild(document.createTextNode(c.waitingSuffix));
          refs.btn.className = 'k-btn k-btn--ink';
          refs.btn.textContent = c.handBack;
          refs.btn.onclick = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            send('hand-back');
          };
        } else if (current.kind === 'asks') {
          refs.text.textContent = current.reason || c.asksFallback;
          refs.btn.className = 'k-btn k-btn--amber';
          refs.btn.textContent = c.done;
          refs.btn.onclick = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            send('done');
          };
        }
      };

      const setInjecting = (active) => {
        if (active) {
          injectingDepth += 1;
          lastHeartbeat = Date.now();
        } else {
          injectingDepth = Math.max(0, injectingDepth - 1);
        }
        syncShield();
      };

      const onWindowKeyOrInput = (ev) => {
        if (!isLocked()) return;
        if (refs.host && ev.target === refs.host && (ev.key === 'Enter' || ev.key === ' ')) {
          return;
        }
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (ev.type === 'keydown') {
          if (ev.key === 'Escape' && bubbleVisible) {
            hideBubble();
            return;
          }
          const pureModifier =
            ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta';
          if (!pureModifier && !ev.repeat) {
            const now = Date.now();
            if (now - lastKeyNudge >= NUDGE_THROTTLE_MS) {
              lastKeyNudge = now;
              nudgePill();
            }
          }
        }
      };

      const onWindowPointerFallback = (ev) => {
        if (!isLocked()) return;
        if (refs.host && ev.target === refs.host) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (ev.type === 'pointerdown' || ev.type === 'contextmenu') {
          const x = typeof ev.clientX === 'number' ? ev.clientX : (window.innerWidth || 800) / 2;
          const y = typeof ev.clientY === 'number' ? ev.clientY : (window.innerHeight || 600) / 2;
          showBubble(x, y);
          nudgePill();
        } else if (ev.type === 'wheel') {
          const now = Date.now();
          if (now - lastWheelNudge >= NUDGE_THROTTLE_MS) {
            lastWheelNudge = now;
            nudgePill();
          }
        }
      };

      for (const evt of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'paste', 'cut', 'drop']) {
        window.addEventListener(evt, onWindowKeyOrInput, { capture: true, passive: false });
      }
      for (const evt of ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart']) {
        window.addEventListener(evt, onWindowPointerFallback, { capture: true, passive: false });
      }
      window.addEventListener('blur', () => {
        if (bubbleVisible) hideBubble();
      });

      globalThis.__kettuExternalOverlayUpdate = render;
      globalThis.__kettuExternalSetInjecting = setInjecting;
      globalThis.__kettuExternalHeartbeat = () => {
        lastHeartbeat = Date.now();
      };
    }

    globalThis.__kettuExternalOverlayUpdate(nextState);
  })();`
}

/** 开关直连覆盖层输入护盾的瞬时通行门（供智能体自身派发 CDP Input 事件时穿透）。 */
export function buildExternalSetInjectingScript(active: boolean): string {
  return `globalThis.__kettuExternalSetInjecting && globalThis.__kettuExternalSetInjecting(${active ? 'true' : 'false'})`
}

/** 刷新直连覆盖层的租约心跳时间戳。 */
export function buildExternalHeartbeatScript(): string {
  return `globalThis.__kettuExternalHeartbeat && globalThis.__kettuExternalHeartbeat()`
}
