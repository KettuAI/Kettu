// Isolated-world overlay and auto-takeover watcher injected into external Chrome tabs.
// Uses a Shadow DOM host with aria-hidden="true" so it never alters page CSS or accessibility trees.

import type { SurfaceControl } from '@shared/control'

export const EXTERNAL_CONTROL_BINDING = '__kettuExternalControl'
export const EXTERNAL_ISOLATED_WORLD = 'kettu-external-control'

export interface ExternalOverlayState {
  kind: SurfaceControl['kind']
  agentName: string
  autoTakeOver: boolean
}

/**
 * Generates self-contained JS evaluated inside a CDP isolated world to mount or update Kettu's
 * Edge light, bottom control pill, and trusted-input auto-takeover listener.
 */
export function buildExternalOverlayScript(state: ExternalOverlayState): string {
  const payload = JSON.stringify(state)
  return `(() => {
    const state = ${payload};
    const HOST_ID = '__kettu_ext_overlay_host__';
    const send = (type) => {
      try {
        const fn = globalThis[${JSON.stringify(EXTERNAL_CONTROL_BINDING)}];
        if (typeof fn === 'function') fn(JSON.stringify({ type }));
      } catch {}
    };

    if (!globalThis.__kettuInputHooked) {
      globalThis.__kettuInputHooked = true;
      const onUserInput = (event) => {
        if (!event.isTrusted) return;
        const cur = globalThis.__kettuOverlayState;
        if (!cur || cur.kind !== 'agent' || !cur.autoTakeOver) return;
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        if (path.some((node) => node && node.id === HOST_ID)) return;
        send('user-input');
      };
      window.addEventListener('pointerdown', onUserInput, { capture: true, passive: true });
      window.addEventListener('keydown', onUserInput, { capture: true, passive: true });
    }
    globalThis.__kettuOverlayState = state;

    let host = document.getElementById(HOST_ID);
    if (state.kind === 'idle') {
      if (host) host.remove();
      return;
    }

    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;contain:layout style;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = \`
        .k-light {
          position: fixed; inset: 0; pointer-events: none; overflow: hidden;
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
        .k-pill-dock {
          position: fixed; left: 50%; bottom: 16px; translate: -50% 0;
          pointer-events: auto; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
        }
        .k-pill {
          display: inline-flex; align-items: center; gap: 8px;
          height: 36px; padding: 0 6px 0 12px; border-radius: 11px;
          background: rgba(255, 255, 255, 0.96); color: rgba(0, 0, 0, 0.72);
          box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.14), 0 12px 28px -10px rgba(0, 0, 0, 0.22);
          font-size: 12.5px; line-height: 1; white-space: nowrap;
        }
        .k-pill b { font-weight: 500; color: rgba(0, 0, 0, 0.9); }
        .k-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #f2581b; }
        .k-pill[data-kind="you"] .k-dot { background: #0ea5e9; }
        .k-pill[data-kind="asks"] .k-dot { background: #a855f7; }
        .k-btn {
          border: 0; border-radius: 7px; height: 24px; padding: 0 9px;
          font: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
          background: rgba(0, 0, 0, 0.06); color: rgba(0, 0, 0, 0.88);
        }
        .k-btn:hover { background: rgba(0, 0, 0, 0.11); }
        .k-btn--ink { background: #18181b; color: #ffffff; }
        .k-btn--ink:hover { opacity: 0.9; }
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
        <div class="k-pill-dock">
          <div class="k-pill" data-kind="agent">
            <span class="k-dot"></span>
            <span class="k-text"></span>
            <button type="button" class="k-btn"></button>
          </div>
        </div>
      \`;
      shadow.appendChild(root);
      host.__kettuShadow = shadow;
      (document.documentElement || document.body).appendChild(host);
    }

    const shadow = host.__kettuShadow;
    if (!shadow) return;
    const light = shadow.querySelector('.k-light');
    const pill = shadow.querySelector('.k-pill');
    const text = shadow.querySelector('.k-text');
    const btn = shadow.querySelector('.k-btn');
    if (!light || !pill || !text || !btn) return;

    pill.setAttribute('data-kind', state.kind);
    light.setAttribute('data-off', state.kind === 'agent' ? 'false' : 'true');

    if (state.kind === 'agent') {
      text.innerHTML = '';
      const b = document.createElement('b');
      b.textContent = state.agentName;
      text.appendChild(b);
      text.appendChild(document.createTextNode(' is using this tab'));
      btn.className = 'k-btn';
      btn.textContent = 'Take over';
      btn.onclick = () => send('take-over');
    } else if (state.kind === 'you') {
      text.innerHTML = '';
      const b = document.createElement('b');
      b.textContent = 'You took over';
      text.appendChild(b);
      text.appendChild(document.createTextNode(' · ' + state.agentName + ' is waiting'));
      btn.className = 'k-btn k-btn--ink';
      btn.textContent = 'Hand back';
      btn.onclick = () => send('hand-back');
    } else if (state.kind === 'asks') {
      text.textContent = state.agentName + ' asked you to finish this step';
      btn.className = 'k-btn k-btn--amber';
      btn.textContent = 'Done';
      btn.onclick = () => send('done');
    }
  })();`
}
