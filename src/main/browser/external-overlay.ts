// 外部浏览器（Chrome 144+ 原生直连）隔离世界覆盖层脚本：
// 在受控标签页中注入全屏锁屏护盾、狐狸橙边缘光、原地拦截气泡与底部控制胶囊，
// 通过同步注入通行门与心跳看门狗，严格保证同一时刻只有智能体或用户一方可操作网页。

import type { SurfaceControl } from '@shared/control'

export const EXTERNAL_CONTROL_BINDING = '__kettuExternalControl'
export const EXTERNAL_ISOLATED_WORLD = 'kettu-external-control'

/** 直连覆盖层宿主元素固定 ID，供点击遮挡检测自动跳过。 */
export const EXTERNAL_OVERLAY_HOST_ID = '__kettu_ext_overlay_host__'

/** 护盾心跳租约超时毫秒数：若连接异常断开或桌面端退出，超时自动自毁护盾避免页面卡死。 */
export const EXTERNAL_HEARTBEAT_TTL_MS = 4_500

export interface ExternalOverlayState {
  kind: SurfaceControl['kind']
  agentName: string
  reason?: string | null
  locale?: string | null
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
    const BINDING = ${JSON.stringify(EXTERNAL_CONTROL_BINDING)};
    const HEARTBEAT_TTL_MS = ${EXTERNAL_HEARTBEAT_TTL_MS};
    const BUBBLE_MS = 2600;
    const NUDGE_THROTTLE_MS = 450;

    if (!globalThis.__kettuExternalOverlayInit) {
      globalThis.__kettuExternalOverlayInit = true;
      let current = { kind: 'idle', agentName: 'Kettu Agent', reason: '', locale: '' };
      let injectingDepth = 0;
      let lastHeartbeat = Date.now();
      let watchdogTimer = null;
      let bubbleTimer = null;
      let nudgeTimer = null;
      let lastWheelNudge = 0;
      let lastKeyNudge = 0;
      let bubbleVisible = false;

      const refs = {
        host: null,
        shadow: null,
        light: null,
        shield: null,
        bubble: null,
        pill: null,
        text: null,
        btn: null,
      };

      const send = (type) => {
        try {
          const fn = globalThis[BINDING];
          if (typeof fn === 'function') fn(JSON.stringify({ type }));
        } catch {}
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
        }, 340);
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
        current = { ...current, kind: 'idle' };
        const existing = document.getElementById(HOST_ID);
        if (existing) existing.remove();
        refs.host = null;
        refs.shadow = null;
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
        btn.className = 'k-btn k-btn--fox';
        btn.textContent = c.takeOver;
        btn.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); });
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          triggerTakeOver();
        });

        refs.bubble.append(textBox, btn);
        refs.bubble.setAttribute('data-visible', 'true');
        bubbleVisible = true;

        const edgePad = 12;
        const gap = 14;
        const vw = window.innerWidth || document.documentElement.clientWidth || 800;
        const vh = window.innerHeight || document.documentElement.clientHeight || 600;
        const rect = refs.bubble.getBoundingClientRect();
        const halfW = (rect.width || 240) / 2;
        const h = rect.height || 48;
        const clampedX = Math.min(Math.max(clientX, halfW + edgePad), Math.max(halfW + edgePad, vw - halfW - edgePad));
        const below = clientY < h + gap + edgePad;
        const top = below
          ? Math.min(vh - h - edgePad, clientY + gap)
          : Math.max(edgePad, clientY - h - gap);
        refs.bubble.style.left = clampedX + 'px';
        refs.bubble.style.top = top + 'px';
        refs.bubble.setAttribute('data-below', below ? 'true' : 'false');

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
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Inter", sans-serif;
          }
          .k-light {
            position: fixed; inset: 0; pointer-events: none; overflow: hidden; z-index: 1;
            transition: opacity 320ms ease;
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
            background: conic-gradient(#ff5a1f, #ffad33 25%, #ff4d79 50%, #ff8a4c 75%, #ff5a1f);
            animation: k-turn 14s linear infinite;
          }
          .k-glow { --w: 10px; opacity: 0.58; filter: blur(14px); }
          .k-core { --w: 3.5px; opacity: 0.42; filter: blur(3px); }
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
          .k-bubble {
            position: fixed; z-index: 3; transform: translateX(-50%);
            display: none; align-items: center; gap: 10px;
            padding: 8px 10px 8px 12px; border-radius: 12px;
            background: rgba(15, 23, 42, 0.94); color: #f8fafc;
            box-shadow: 0 12px 30px rgba(15, 23, 42, 0.36), inset 0 0 0 1px rgba(255, 255, 255, 0.14);
            backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
            pointer-events: auto; user-select: none; max-width: min(360px, calc(100vw - 24px));
          }
          .k-bubble[data-visible="true"] { display: inline-flex; }
          .k-bubble-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
          .k-bubble-text b {
            font-size: 12.5px; font-weight: 600; line-height: 1.25; color: #f8fafc;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          }
          .k-bubble-text span {
            font-size: 11.5px; font-weight: 400; line-height: 1.25; color: rgba(248, 250, 252, 0.72);
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          }
          .k-pill-dock {
            position: fixed; left: 50%; bottom: 16px; translate: -50% 0; z-index: 4;
            pointer-events: auto;
          }
          .k-pill {
            display: inline-flex; align-items: center; gap: 8px;
            height: 36px; padding: 0 6px 0 12px; border-radius: 11px;
            background: rgba(255, 255, 255, 0.96); color: rgba(0, 0, 0, 0.72);
            box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.14), 0 12px 28px -10px rgba(0, 0, 0, 0.22);
            font-size: 12.5px; line-height: 1; white-space: nowrap; user-select: none;
          }
          .k-pill[data-nudge="true"] { animation: k-nudge 320ms cubic-bezier(0.36, 0.07, 0.19, 0.97); }
          @keyframes k-nudge {
            0%, 100% { transform: translate(0, 0); }
            25% { transform: translate(-5px, -2px); }
            50% { transform: translate(5px, -2px); }
            75% { transform: translate(-3px, 0); }
          }
          .k-pill b { font-weight: 500; color: rgba(0, 0, 0, 0.9); }
          .k-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #f2581b; }
          .k-pill[data-kind="you"] .k-dot { background: #0ea5e9; }
          .k-pill[data-kind="asks"] .k-dot { background: #a855f7; }
          .k-btn {
            border: 0; border-radius: 7px; height: 24px; padding: 0 9px;
            font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; flex: none;
            background: rgba(0, 0, 0, 0.06); color: rgba(0, 0, 0, 0.88);
          }
          .k-btn:hover { background: rgba(0, 0, 0, 0.11); }
          .k-btn--ink { background: #18181b; color: #ffffff; }
          .k-btn--ink:hover { opacity: 0.9; }
          .k-btn--fox { background: #f2581b; color: #ffffff; }
          .k-btn--fox:hover { background: #ea580c; }
          .k-btn--amber { background: rgba(245, 158, 11, 0.22); color: #b45309; }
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
              <span class="k-dot"></span>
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
        if (!refs.light || !refs.pill || !refs.text || !refs.btn) return;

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
