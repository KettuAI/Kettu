// Unhandled wheel-delta forwarding protocol and bridge script snippet for Tier-2 GenUI HTML
// iframes, avoiding Windows Chromium OOPIF scroll-chaining stalls over non-scrollable cards.

/** Maximum single-event wheel delta in CSS pixels accepted from an untrusted GenUI iframe. */
export const GENUI_MAX_WHEEL_DELTA_PX = 4000

/** CSS pixel height assumed for one line when `deltaMode === 1` (DOM_DELTA_LINE). */
const WHEEL_LINE_PX = 16

/** Validated wheel message forwarded from a Tier-2 GenUI iframe bridge. */
export interface GenUiWheelMessage {
  deltaX: number
  deltaY: number
  deltaMode: 0 | 1 | 2
  prevented: boolean
}

/** Validates an untrusted `wheel` bridge message payload from a Tier-2 GenUI iframe. */
export function parseGenUiWheelMessage(msg: Record<string, unknown>): GenUiWheelMessage | null {
  if (msg.type !== 'wheel') return null
  const deltaX = typeof msg.deltaX === 'number' && Number.isFinite(msg.deltaX) ? msg.deltaX : null
  const deltaY = typeof msg.deltaY === 'number' && Number.isFinite(msg.deltaY) ? msg.deltaY : null
  if (deltaX === null || deltaY === null) return null
  if (deltaX === 0 && deltaY === 0) return null
  const rawMode = msg.deltaMode
  const deltaMode: 0 | 1 | 2 = rawMode === 1 || rawMode === 2 ? rawMode : 0
  return {
    deltaX,
    deltaY,
    deltaMode,
    prevented: msg.prevented === true,
  }
}

function clampWheelPx(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0
  return Math.max(-GENUI_MAX_WHEEL_DELTA_PX, Math.min(GENUI_MAX_WHEEL_DELTA_PX, value))
}

/** Converts a validated GenUI wheel message into clamped CSS pixel deltas. */
export function normalizeGenUiWheelDelta(
  wheel: Pick<GenUiWheelMessage, 'deltaX' | 'deltaY' | 'deltaMode'>,
  viewportHeight: number,
  viewportWidth: number,
): { dx: number; dy: number } {
  const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 100
  const safeWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 100
  const scaleY = wheel.deltaMode === 1 ? WHEEL_LINE_PX : wheel.deltaMode === 2 ? safeHeight : 1
  const scaleX = wheel.deltaMode === 1 ? WHEEL_LINE_PX : wheel.deltaMode === 2 ? safeWidth : 1
  return {
    dx: clampWheelPx(wheel.deltaX * scaleX),
    dy: clampWheelPx(wheel.deltaY * scaleY),
  }
}

/**
 * Inline JS snippet embedded inside `buildGenUiBridgeScript`'s IIFE. Attaches a bubble-phase
 * non-passive `wheel` listener after card scripts load so any card handler calling
 * `preventDefault()` or any scrollable element inside the iframe still takes priority; when
 * nothing inside the iframe can scroll in the wheel direction, cancels native OOPIF chaining
 * (when cancelable) and posts the delta to the host scroll container.
 */
export const GENUI_WHEEL_BRIDGE_SCRIPT = `
  function canScrollAxis(el, delta, vertical, isRoot) {
    if (!delta) return false;
    var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    var ov = style ? (vertical ? style.overflowY : style.overflowX) : '';
    if (isRoot) {
      if (ov === 'visible' && document.body && window.getComputedStyle) {
        var bodyStyle = window.getComputedStyle(document.body);
        ov = vertical ? bodyStyle.overflowY : bodyStyle.overflowX;
      }
      if (ov === 'hidden' || ov === 'clip') return false;
    } else if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') {
      return false;
    }
    var size = vertical ? el.scrollHeight : el.scrollWidth;
    var view = vertical ? el.clientHeight : el.clientWidth;
    if (size <= view + 1) return false;
    var pos = vertical ? el.scrollTop : el.scrollLeft;
    return delta < 0 ? pos > 0 : pos + view < size - 1;
  }

  function hasInnerScrollTarget(target, dx, dy) {
    var root = document.scrollingElement || document.documentElement;
    var node = target;
    while (node) {
      if (node.nodeType === 1 && node !== root) {
        if (canScrollAxis(node, dy, true, false) || canScrollAxis(node, dx, false, false)) {
          return true;
        }
      }
      if (node.parentNode) {
        node = node.parentNode;
      } else if (node.host) {
        node = node.host;
      } else {
        break;
      }
    }
    return !!(root && (canScrollAxis(root, dy, true, true) || canScrollAxis(root, dx, false, true)));
  }

  var wheelAttached = false;
  function onWheel(e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey) return;
    var dx = typeof e.deltaX === 'number' && isFinite(e.deltaX) ? e.deltaX : 0;
    var dy = typeof e.deltaY === 'number' && isFinite(e.deltaY) ? e.deltaY : 0;
    if (dx === 0 && dy === 0) return;
    if (hasInnerScrollTarget(e.target, dx, dy)) return;
    var prevented = false;
    if (e.cancelable) {
      e.preventDefault();
      prevented = true;
    }
    post('wheel', { deltaX: dx, deltaY: dy, deltaMode: e.deltaMode || 0, prevented: prevented });
  }

  function attachWheel() {
    if (wheelAttached) return;
    wheelAttached = true;
    window.addEventListener('wheel', onWheel, { passive: false });
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', function () { setTimeout(attachWheel, 0); });
  } else {
    setTimeout(attachWheel, 0);
  }
  window.addEventListener('load', attachWheel);`
