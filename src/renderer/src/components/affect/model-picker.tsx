// affectUI Pro - licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client";

import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  applyModelPickerFill,
  nextModelPickerFillState,
  type ModelPickerFillState,
} from "@shared/model-picker-fill";
import {
  planTriggerWidthMorph,
  shouldRecordTriggerWidth,
} from "@shared/model-picker-morph";
import { computeFlyoutVerticalLayout, computeFlyoutWidth } from "@shared/model-picker-flyout";
import {
  isModelPickerReducedMotion,
  MODEL_PICKER_SWAP_CSS,
  MODEL_PICKER_SWAP_OUT_MS,
  MODEL_PICKER_SWAP_REDUCED_MOTION_CSS,
  nextModelPickerSwapState,
  resolveVisibleOutgoingSwap,
  type SwapLine,
  type SwapState,
} from "@shared/model-picker-swap";
import { useComposerMenuOpen } from "@renderer/lib/composer-menu-state";
import { useLiveHighlight } from "@renderer/lib/use-live-highlight";
import { useProtectedContainer } from "@renderer/components/ui/protected-surface-context";
import { useHostModalLayerId } from "@renderer/components/ui/top-layer-context";
import { activateTopLayer, deactivateTopLayer, nextTopLayerId } from "@renderer/lib/top-layer";
import { listedInMore, RowFix } from "./model-picker-more";
import { activeElementInRoot, eventOriginTarget, eventTargetsContainer } from "../../lib/affect-popover";
import { isRated, StrengthBars, StrengthColumns, strengthsText, useFlyWidths } from "./model-picker-strengths";

/*
 * Model Picker (clean style) – the model menu of an AI chat, in a single self-contained file.
 * Clean style: one white popover with hairline shadows, Inter 13px, a blue accent – no gray tray.
 * A small trigger (glyph, model name, chevron) sits in your composer toolbar; it opens a menu that unfolds softly from it:
 *   · one row per model with three tiny strength bars – Speed, Quality, Cost. Point at a row and its bars fill,
 *     the other rows step back
 *   · Extended thinking and Web search as switches; the Effort control (Low / Medium / High) unfolds under thinking
 *   · the last row of the menu says what the model you point at costs you – first-token time and price –
 *     and its numbers roll when the model or the effort changes
 *   · arrows move, Enter picks, Tab reaches the switches, Esc or a click outside closes
 * The styles are injected below, so no extra files are needed.
 */

export type PickerModel = {
  id: string;
  name: string;
  /** One short line under the name, e.g. "Hardest problems" */
  description?: string;
  /** Glyph in front of the name – any node, sized to 18px. Defaults to the first letter on a soft tile */
  icon?: ReactNode;
  /** Strengths from 1 to 5. Cost 5 is the most expensive. Leave all three out for a router like "Auto" */
  speed?: number;
  quality?: number;
  cost?: number;
  /** Typical time to the first token without extended thinking, in milliseconds */
  latencyMs?: number;
  /** Price per million output tokens, in dollars */
  pricePerM?: number;
  /** Kettu: the heading More models shows the model under, such as its provider */
  group?: string;
  /** Kettu: disables picking this row while still allowing hover to show its footer caption */
  disabled?: boolean;
  /** Kettu: omit the "Varies" placeholder when this model has no speed/quality/cost rating */
  hideUnratedLabel?: boolean;
  /** Kettu: 模型描述下方的额外提示行（例如跨服务商交接提示） */
  note?: ReactNode;
  /** Kettu: 悬停或聚焦该模型行时底部展示的自定义说明 */
  caption?: string;
  /** Kettu: footer caption override while hovering or selecting this row in More models */
  flyCaption?: string;
  /** Kettu: quiet trailing disambiguator shown on More models rows that share a display name */
  flyDetail?: string;
  /** Kettu: the name its row shows; the trigger and the row's tooltip keep `name` */
  short?: string;
  /** Kettu: subtle secondary badge after the model name, e.g. "Current" for an unpinned active row */
  tag?: string;
  /** Kettu: render a hairline separator above this row */
  separated?: boolean;
  /** Kettu: a small accented word after the name, such as "New" */
  mark?: string;
  /** Kettu: why the model cannot be used, or not for long; the description says it in color */
  tone?: "bad" | "gone";
  /** Kettu: what to do about it, in place of the strengths; `pick` chooses another row's model */
  action?: { label: string; pick?: string; onSelect?: () => void };
};

// Kettu: an agent's own levels, such as max, so any id
export type ModelEffort = string;

/** Kettu: a switch of the agent's own in place of Extended thinking and Web search */
export type PickerToggle = {
  id: string;
  label: string;
  icon?: ReactNode;
  /** What the last row says while the switch is pointed at */
  hint?: string;
  on: boolean;
  disabled?: boolean;
  /** Unfolds the switch's icon next to the model name while on, like the thinking bulb */
  flag?: boolean;
  /** Kettu: shows "· label" on the trigger while on, unfolding and folding away like a flag */
  indicator?: boolean;
  /** Kettu: the label as the row and the trigger show it while on, such as words with a light running through them */
  onLabel?: ReactNode;
  /** Kettu: a background for the menu while the switch is on, such as a glow rising from its bottom edge; it fades in and out */
  effect?: ReactNode;
};

/** Kettu: one option inside a segmented setting row, such as Standard / Fast / Ultrafast */
export type PickerSelectChoice = {
  id: string;
  label: string;
  /** What the last row says while this choice is pointed at or focused */
  hint?: string;
  /** Show a concise badge on the trigger while this choice is active */
  trigger?: boolean;
  /** Icon inside the trigger badge */
  icon?: ReactNode;
  /** Visual emphasis for the trigger badge */
  tone?: "accent" | "intense";
};

/** Kettu: a segmented setting row in the model settings section, such as Speed tiers */
export type PickerSelect = {
  id: string;
  label: string;
  hint?: string;
  value: string;
  choices: PickerSelectChoice[];
  onChange: (value: string) => void;
  disabled?: boolean;
};

/** Kettu: a row under the switches that does something else, such as Switch agent; the picker closes first */
export type PickerAction = {
  id: string;
  label: string;
  icon?: ReactNode;
  /** The caption while it is pointed at, such as why it is unavailable */
  hint?: string;
  disabled?: boolean;
  onSelect: () => void;
};

/** Kettu: the words the picker shows and says, translated */
export type PickerLabels = {
  model: string;
  settings: string;
  speed: string;
  quality: string;
  cost: string;
  varies: string;
  moreModels: string;
  searchModels: string;
  noModels: string;
  noMatch: string;
  /** Heading over the models `fillOnly` adds to the list */
  recent: string;
  /** The trigger with no model chosen */
  choose: string;
};

const defaultLabels: PickerLabels = {
  model: "Model",
  settings: "Model settings",
  speed: "Speed",
  quality: "Quality",
  cost: "Cost",
  varies: "Varies",
  moreModels: "More models",
  searchModels: "Search models",
  noModels: "No models available",
  noMatch: "No models match",
  recent: "Recently used",
  choose: "Choose a model",
};

export type ModelPickerProps = {
  models: PickerModel[];
  /** Id of the chosen model (controlled) */
  value?: string;
  defaultValue?: string;
  onChange?: (id: string) => void;
  /** Extended thinking switch */
  thinking?: boolean;
  defaultThinking?: boolean;
  onThinkingChange?: (on: boolean) => void;
  /** Web search switch */
  webSearch?: boolean;
  defaultWebSearch?: boolean;
  onWebSearchChange?: (on: boolean) => void;
  /** How hard the model thinks – only shown while extended thinking is on */
  effort?: ModelEffort;
  defaultEffort?: ModelEffort;
  onEffortChange?: (effort: ModelEffort) => void;
  /** Controlled open state of the menu */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Which edge of the trigger the menu lines up with */
  align?: "start" | "end";
  /** Whether the menu opens below or above the trigger – above suits a composer at the bottom of the screen */
  /** Kettu: when that side has too little room and the other has more, it opens on the other side */
  side?: "bottom" | "top";
  className?: string;
  /** Kettu: the agent's levels; the effort control then shows without thinking and the trigger names the level */
  /** `trigger: false` keeps a level off the trigger, such as the agent's default */
  efforts?: { id: string; label: string; trigger?: false }[];
  effortLabel?: string;
  /** Kettu: what the last row says while the effort control is pointed at */
  effortHint?: string;
  /** Kettu: short note shown in place of the effort control when the chosen model lacks effort levels */
  effortUnavailable?: string;
  /** Kettu: footer caption shown while pointing at the unavailable effort row */
  effortUnavailableHint?: string;
  /** Kettu: your own effort control in place of the levels */
  effortSlot?: ReactNode;
  /** Kettu: ambient floor effect behind the card, such as effort depth glow */
  ambientEffect?: ReactNode;
  /** Kettu: the agent's switches in place of Extended thinking and Web search */
  toggles?: PickerToggle[];
  onToggle?: (id: string, on: boolean) => void;
  /** Kettu: segmented settings of the agent's own, such as Speed tiers */
  selects?: PickerSelect[];
  /** Kettu: rows after the switches that act rather than choose */
  actions?: PickerAction[];
  /** Kettu: optional footer node directly under the model listbox (e.g. "+ Connect a model provider") */
  listFooter?: ReactNode | ((hasMore: boolean) => ReactNode);
  /** Kettu: models behind a More models row, in a card beside the menu with a search field */
  more?: PickerModel[];
  /** Kettu: whether a model of More models matches the search, in place of its name containing it */
  moreFilter?: (model: PickerModel, query: string) => boolean;
  /** Kettu: a quiet line at the foot of the More models card, such as where the list comes from */
  moreNote?: ReactNode;
  /** Kettu: the ids of More models in the order its card lists them */
  moreOrder?: readonly string[];
  /** Kettu: models More models lists for a search only, after the ones that are in the menu */
  searchMore?: PickerModel[];
  /** Kettu: what More models says when a search finds nothing, in place of `labels.noMatch` */
  moreEmpty?: (query: string) => ReactNode;
  /** Kettu: something before the glyph on the trigger, such as a warning dot */
  triggerLead?: ReactNode;
  /** Kettu: 触发器上覆盖已选模型图标的自定义图标（如多厂商 Agent 固定展示自身标志），下拉列表仍保留各模型图标 */
  triggerGlyph?: ReactNode;
  /** Kettu: omit the chosen model's glyph on the trigger while keeping glyphs inside the menu */
  hideTriggerGlyph?: boolean;
  /** Kettu: the trigger's accessible name in place of "Model: …" */
  triggerLabel?: string;
  /** Kettu: native hover tooltip on the trigger button */
  triggerTitle?: string;
  /** Kettu: what the trigger shows in place of the chosen model's glyph, name and details */
  trigger?: ReactNode;
  /** Kettu: a column at the menu's left, such as the agents whose models it lists */
  rail?: ReactNode;
  /** Kettu: the card's heading in place of "Model" and the strength columns; as a function it gets
   * the pointed row (in the list or More models), else the chosen one, whether a row is pointed,
   * and whether any visible row carries ratings */
  head?: ReactNode | ((row: PickerModel | undefined, pointing: boolean, anyRated?: boolean) => ReactNode);
  /** Kettu: the models are being read; the list holds placeholders and the last row says this */
  busy?: string;
  /** Kettu: what the last row says while no row or control is pointed at */
  idleCaption?: string;
  /** Kettu: promote leading More models into the main list while the open menu keeps its height */
  fillList?: boolean;
  /** Kettu: the ids in the order the list and More models show them, whatever the fill promotes */
  order?: readonly string[];
  /** Kettu: the only models of More models the fill may promote, in order, under a heading of their own */
  fillOnly?: readonly string[];
  /** Kettu: identity of the currently shown card (e.g. viewed agent or roles) */
  cardKey?: string;
  /** Kettu: directional entrance when switching cards via the rail */
  cardEnter?: "up" | "down" | null;
  /** Kettu: custom card body under the head (e.g. signed-out or blocked agent state) */
  cardBody?: ReactNode;
  /** Kettu: draws the trigger itself, from the button it would be */
  drawTrigger?: (button: ReactElement<ComponentProps<"button">>) => ReactNode;
  /** Kettu: morph trigger width when this key changes after a pick */
  triggerMorphKey?: string;
  /** Kettu: invoke onChange even when clicking the already-selected row */
  allowReselect?: boolean;
  /** Kettu: increment to move keyboard focus into the model list */
  focusListToken?: number;
  /** Kettu: move keyboard focus back to the rail on ArrowLeft from the list */
  onFocusRail?: () => void;
  /** Kettu: hide the built-in trigger button when anchored to an external element (e.g. @ popover or inline chip) */
  hideTrigger?: boolean;
  /** Kettu: external anchor element when `hideTrigger` is true */
  anchorRef?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  /** Kettu: whether clicking a model row closes the menu immediately (default true; false for two-step confirm) */
  closeOnSelect?: boolean;
  /** Kettu: double-clicking a model row selects and commits immediately */
  onDoublePick?: (id: string) => void;
  /** Kettu: pressing Enter in the model list when `closeOnSelect` is false commits the highlighted/selected model */
  onEnterConfirm?: (id: string) => void;
  /** Kettu: additional setting row(s) rendered directly beneath the effort control */
  extraSettings?: ReactNode | ((side: "left" | "right") => ReactNode);
  /** Kettu: custom action rendered at the right side of the footer (e.g. Insert / Update button) */
  footerAction?: ReactNode;
  /** Kettu: external side panel docked beside the popover card (mutually exclusive with More models) */
  sidePanel?: ReactNode | ((side: "left" | "right") => ReactNode);
  /** Kettu: notified whenever the More models flyout opens or closes */
  onFlyOpenChange?: (open: boolean) => void;
  /** Kettu: increment to imperatively close the More models flyout (e.g. when another side panel opens) */
  closeFlyToken?: number;
  /** Kettu: optional Escape interceptor; returning true keeps the picker open */
  onEscape?: () => boolean;
  labels?: Partial<PickerLabels>;
};

/* ---------- Helpers ---------- */

const EFFORTS: { id: ModelEffort; label: string }[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
];
/** How much longer the first token takes while the model thinks first */
const THINK_FACTOR: Record<ModelEffort, number | undefined> = { low: 1.6, medium: 2.5, high: 4 };

const ease = (t: number) => 1 - Math.pow(1 - t, 4);
const reduced = () =>
  typeof window !== "undefined" &&
  isModelPickerReducedMotion({
    reduceMotionAttr: document.documentElement.dataset.reduceMotion,
    motionNoneAttr: document.documentElement.hasAttribute("data-motion-none"),
    prefersReducedMotion:
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  });
const pad = (n: number) => String(n).padStart(2, "0");
/** 2.1s under a minute, then 2m 05s and 1h 04m – a long think never reads 125.0s */
const seconds = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${pad(Math.floor(s % 60))}s`;
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
};
/** $25, $3.75, $12,345.50 – and <$0.01 for a price that would round to nothing */
const dollars = (n: number, target: number) => {
  if (target > 0 && target < 0.01) return "<$0.01";
  const digits = Number.isInteger(target) ? 0 : 2;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
};
/** A number the API sent broken (NaN, Infinity) counts as not given */
const finite = (n: number | undefined) => (n !== undefined && Number.isFinite(n) ? n : undefined);
/** The first whole letter or digit – never half an emoji */
const initial = (name: string) => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "").toUpperCase();

/** Rolls a set of named numbers from where they are to their targets, in one animation frame loop */
function useRolling(target: Record<string, number>, duration: number) {
  const [shown, setShown] = useState(target);
  const current = useRef(target);
  const signature = JSON.stringify(target);
  useEffect(() => {
    const to = JSON.parse(signature) as Record<string, number>;
    const from = { ...current.current };
    if (reduced() || Object.keys(to).every((k) => from[k] === to[k])) {
      current.current = to;
      setShown(to);
      return;
    }
    const start = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const e = ease(t);
      const next: Record<string, number> = {};
      for (const k in to)
        next[k] = (from[k] ?? to[k]) + (to[k] - (from[k] ?? to[k])) * e;
      current.current = next;
      setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [signature, duration]);
  return shown;
}

/**
 * Text that changes without a jump: the old line stays for a moment and fades out underneath while the new one fades in.
 * Quick changes just retarget – nothing piles up.
 */
export function Swap({
  id,
  children,
  allowOutgoing = true,
}: {
  id: string;
  children: ReactNode;
  allowOutgoing?: boolean;
}) {
  const last = useRef<SwapLine<ReactNode>>({ id, node: children });
  const [swap, setSwap] = useState<SwapState<ReactNode>>({ shownId: id, outgoing: null });
  const isReduced = reduced();
  const nextSwap = nextModelPickerSwapState({
    state: swap,
    nextId: id,
    previous: last.current,
    reducedMotion: isReduced,
    allowOutgoing,
  });
  if (nextSwap !== swap) {
    setSwap(nextSwap);
  } else {
    last.current = { id, node: children };
  }
  const visibleOut = resolveVisibleOutgoingSwap(nextSwap.outgoing, {
    reducedMotion: isReduced,
    allowOutgoing,
  });
  useEffect(() => {
    if (!visibleOut) return;
    const timer = window.setTimeout(() => {
      setSwap((cur) => (cur.outgoing ? { shownId: cur.shownId, outgoing: null } : cur));
    }, MODEL_PICKER_SWAP_OUT_MS);
    return () => window.clearTimeout(timer);
  }, [visibleOut]);
  return (
    <span className="ui-mdpc__swap">
      {visibleOut && (
        <span key={`out-${visibleOut.id}`} className="ui-mdpc__swap-item" data-out="" aria-hidden="true">
          {visibleOut.node}
        </span>
      )}
      <span key={id} className="ui-mdpc__swap-item" dir="auto">
        {children}
      </span>
    </span>
  );
}

/* ---------- Icons ---------- */

const line = {
  stroke: "currentColor",
  strokeWidth: 1.2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;
const ChevronIcon = () => (
  <svg className="ui-mdpc__chevron" width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="m3 4.5 3 3 3-3" {...line} />
  </svg>
);
const CheckIcon = () => (
  <svg className="ui-mdpc__check" width="16" height="16" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="m3.4 7.3 2.4 2.4 4.8-5.2" {...line} strokeWidth={1.3} />
  </svg>
);
const ThinkIcon = () => (
  <svg width="16" height="16" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M5.3 10.6h3.4M5.8 12.3h2.4M7 1.7a3.9 3.9 0 0 0-2.3 7c.4.3.6.7.6 1.1v.1h3.4v-.1c0-.4.2-.8.6-1.1A3.9 3.9 0 0 0 7 1.7Z" {...line} />
  </svg>
);
const GlobeIcon = () => (
  <svg width="16" height="16" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <circle cx="7" cy="7" r="5.3" {...line} />
    <path d="M1.9 7h10.2M7 1.7c1.4 1.5 2 3.3 2 5.3s-.6 3.8-2 5.3c-1.4-1.5-2-3.3-2-5.3s.6-3.8 2-5.3Z" {...line} />
  </svg>
);

function Glyph({ model }: { model: PickerModel }) {
  return (
    <span className="ui-mdpc__glyph" aria-hidden="true">
      {model.icon ?? initial(model.name)}
    </span>
  );
}

/** Kettu: where the menu can show – the window, narrowed by any ancestor that clips, such as a pane of a split view or a screen's scroller. */
function shownBounds(el: Element | null): { left: number; right: number; top: number; bottom: number } {
  let left = 0;
  let right = document.documentElement.clientWidth;
  let top = 0;
  let bottom = document.documentElement.clientHeight;
  for (let e = el?.parentElement; e; e = e.parentElement) {
    const style = getComputedStyle(e);
    const box = e.getBoundingClientRect();
    if (style.overflowX !== "visible") {
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
    }
    if (style.overflowY !== "visible") {
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
  }
  return { left, right, top, bottom };
}

/** Kettu: right of the menu when the More models card fits there, else the side with more room. */
function flySideFor(menuLeft: number, menuRight: number, start: number, end: number, width: number): "right" | "left" {
  const right = end - 12 - (menuRight + 6);
  const left = menuLeft - 6 - (start + 12);
  return right >= width || right >= left ? "right" : "left";
}

/** Measures the height (px) a vertical flex/block container's in-flow items require without flex stretch. */
function measureFlowColumnContentHeight(el: HTMLElement): number {
  const style = getComputedStyle(el);
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Number.parseFloat(style.paddingBottom) || 0;
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0;
  const rowGap = Number.parseFloat(style.rowGap) || 0;

  let content = 0;
  let inFlowCount = 0;
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (!(child instanceof HTMLElement)) continue;
    const childStyle = getComputedStyle(child);
    if (
      childStyle.display === "none" ||
      childStyle.position === "absolute" ||
      childStyle.position === "fixed"
    ) {
      continue;
    }
    const marginTop = Number.parseFloat(childStyle.marginTop) || 0;
    const marginBottom = Number.parseFloat(childStyle.marginBottom) || 0;
    const flexGrow = Number.parseFloat(childStyle.flexGrow) || 0;
    const childHeight =
      flexGrow > 0 && child.children.length > 0
        ? measureFlowColumnContentHeight(child)
        : child.offsetHeight;
    content += marginTop + childHeight + marginBottom;
    inFlowCount += 1;
  }
  if (inFlowCount > 1) content += rowGap * (inFlowCount - 1);
  return Math.ceil(borderTop + padTop + content + padBottom + borderBottom);
}

/** Measures the minimum height (px) required by the rail's own items so icons never overlap or clip. */
function measureRailMinHeight(
  pop: HTMLElement | null,
  card: HTMLElement | null,
  hasRail: boolean,
): number | undefined {
  if (!hasRail || !pop) return undefined;
  const first = pop.firstElementChild;
  if (
    !(first instanceof HTMLElement) ||
    first === card ||
    first.classList.contains("ui-mdpc__glow") ||
    first.classList.contains("ui-mdpc__foot")
  ) {
    return undefined;
  }
  const h = measureFlowColumnContentHeight(first);
  return h > 0 ? h : undefined;
}

/** Measures the spring spacer height in unscaled layout pixels, rounding down to avoid subpixel list overflow. */
function measureSpringHeight(pop: HTMLElement | null, spring: HTMLElement | null): number {
  if (!spring) return 0;
  const offset = spring.offsetHeight;
  if (!pop || pop.offsetHeight <= 0) return offset;
  const popRect = pop.getBoundingClientRect();
  if (popRect.height <= 0) return offset;
  const scale = popRect.height / pop.offsetHeight;
  if (!Number.isFinite(scale) || scale <= 0) return offset;
  const unscaled = spring.getBoundingClientRect().height / scale;
  return Number.isFinite(unscaled) ? Math.max(0, Math.floor(unscaled + 1e-3)) : offset;
}

/** Measures card chrome height excluding the dynamic list, More row, and spring spacer. */
function measureCardChromeHeight(
  card: HTMLElement | null,
  list: HTMLElement | null,
  more: HTMLElement | null,
  spring: HTMLElement | null,
): number {
  if (!card) return 0;
  let total = 0;
  for (let child = card.firstElementChild; child; child = child.nextElementSibling) {
    if (child === list || child === more || child === spring) continue;
    if (child instanceof HTMLElement) total += child.offsetHeight;
  }
  return total;
}

/** Estimates rendered height of the next candidate overflow row, avoiding single tall-note outliers. */
function measureFillRowHeight(
  list: HTMLElement | null,
  nextMore: PickerModel | undefined,
  anyRated: boolean,
): number | undefined {
  if (!list) return undefined;
  let minAll = Infinity;
  let matchHeight: number | undefined;
  const nextHasDesc = Boolean(nextMore?.description || nextMore?.note);
  for (let el = list.firstElementChild; el; el = el.nextElementSibling) {
    if (!(el instanceof HTMLElement) || !el.classList.contains("ui-mdpc__option")) continue;
    const h = el.offsetHeight;
    if (h <= 0) continue;
    const hasNote = el.querySelector(".kmp-optnote") !== null;
    const hasDesc = el.querySelector(".ui-mdpc__desc") !== null;
    if (!hasNote && h < minAll) minAll = h;
    if (!hasNote && hasDesc === nextHasDesc) matchHeight = h;
  }
  if (matchHeight !== undefined) return matchHeight;
  if (!nextHasDesc && !anyRated && Number.isFinite(minAll)) return Math.min(minAll, 32);
  if (Number.isFinite(minAll)) return minAll;
  const last = list.lastElementChild;
  return last instanceof HTMLElement && last.classList.contains("ui-mdpc__option") && last.offsetHeight > 0
    ? last.offsetHeight
    : undefined;
}

type OptionProps = {
  model: PickerModel;
  index: number;
  optionId: string;
  selected: boolean;
  active: boolean;
  lit: boolean;
  labels: PickerLabels;
  onPoint: (index: number) => void;
  onPick: (index: number) => void;
  /** Kettu: chooses a model by its id, for a row that offers another one */
  onPickId: (id: string) => void;
  onDoublePick?: (index: number) => void;
};

/** One model row – memoized, so pointing at a row in a long list stays quick */
const Option = memo(function Option({ model: m, index: i, optionId, selected, active, lit, labels, onPoint, onPick, onPickId, onDoublePick }: OptionProps) {
  const rated = isRated(m);
  return (
    <div
      id={optionId}
      role="option"
      aria-selected={selected}
      aria-disabled={m.disabled || undefined}
      aria-label={`${m.name}${m.tag ? `, ${m.tag}` : ""}${m.description ? `, ${m.description}` : ""}${strengthsText(m, labels)}`}
      className="ui-mdpc__option"
      data-opt-index={i}
      data-disabled={m.disabled ? "true" : undefined}
      data-fixable={m.disabled && m.action ? "" : undefined}
      data-tone={m.tone}
      data-active={active ? "" : undefined}
      data-lit={lit ? "" : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType !== "mouse") return;
        onPoint(i);
      }}
      onClick={() => {
        if (!m.disabled || m.action) onPick(i);
      }}
      onDoubleClick={() => {
        if (!m.disabled) onDoublePick?.(i);
      }}
    >
      <Glyph model={m} />
      <span className="ui-mdpc__text">
        <span className="ui-mdpc__title">
          <span className="ui-mdpc__title-name" dir="auto" title={m.name}>
            {m.short ?? m.name}
          </span>
          {m.mark && <span className="kmp-new">{m.mark}</span>}
          {m.tag && <span className="ui-mdpc__tag">{m.tag}</span>}
          {selected && <CheckIcon />}
        </span>
        {m.description && (
          <span className="ui-mdpc__desc" dir="auto" title={m.description}>
            {m.description}
          </span>
        )}
        {m.note && <span className="kmp-optnote">{m.note}</span>}
      </span>
      {m.action ? <RowFix action={m.action} onPick={onPickId} /> : rated ? (
        <StrengthBars model={m} />
      ) : m.hideUnratedLabel ? null : (
        <span className="ui-mdpc__varies" aria-hidden="true">
          {labels.varies}
        </span>
      )}
    </div>
  );
});

/** Kettu: one segmented setting row (e.g. Speed tiers) with a sliding thumb and arrow-key support */
function PickerSelectRow({
  select,
  uid,
  isOpen,
  cardKey,
  onHint,
}: {
  select: PickerSelect;
  uid: string;
  isOpen: boolean;
  cardKey?: string;
  onHint: (hint: string | null) => void;
}) {
  const segRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const [thumb, setThumb] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const choiceIds = select.choices.map((c) => c.id).join(" ");
  const prevContext = useRef<string>("");
  useLayoutEffect(() => {
    const seg = segRef.current;
    if (!seg) return;
    const context = `${isOpen ? "1" : "0"}:${cardKey ?? ""}:${choiceIds}`;
    const instant = prevContext.current !== context;
    prevContext.current = context;
    let raf = 0;
    const measure = (snap: boolean) => {
      const btn = seg.querySelector<HTMLElement>(`[data-choice="${CSS.escape(select.value)}"]`);
      const next = btn ? { x: btn.offsetLeft, y: btn.offsetTop, w: btn.offsetWidth, h: btn.offsetHeight } : null;
      const thumbEl = thumbRef.current;
      if (snap && thumbEl && next) {
        thumbEl.style.transition = "none";
        seg.style.setProperty("--x", `${next.x}px`);
        seg.style.setProperty("--y", `${next.y}px`);
        seg.style.setProperty("--w", `${next.w}px`);
        seg.style.setProperty("--h", `${next.h}px`);
        void thumbEl.offsetWidth;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => thumbEl.style.removeProperty("transition"));
      }
      setThumb(next);
    };
    measure(instant);
    const observer = new ResizeObserver(() => measure(true));
    observer.observe(seg);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [select.value, isOpen, choiceIds, cardKey]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (select.disabled || select.choices.length === 0) return;
    const i = select.choices.findIndex((c) => c.id === select.value);
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!step) return;
    e.preventDefault();
    const start = i < 0 ? 0 : i;
    const next = select.choices[(start + step + select.choices.length) % select.choices.length];
    if (!next) return;
    select.onChange(next.id);
    segRef.current?.querySelector<HTMLElement>(`[data-choice="${CSS.escape(next.id)}"]`)?.focus();
  };
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const shownChoice = select.choices.find((c) => c.id === (hoveredId ?? select.value));
  const shownHint = shownChoice?.hint;
  return (
    <div
      className="ui-mdpc__effort ui-mdpc__effort--own ui-mdpc__select-row"
      data-disabled={select.disabled ? "" : undefined}
      onPointerEnter={(e) => e.pointerType === "mouse" && onHint(`select:${select.id}`)}
      onPointerLeave={() => {
        setHoveredId(null);
        onHint(null);
      }}
    >
      <span className="ui-mdpc__select-head">
        <span className="ui-mdpc__effort-label" id={`${uid}-sel-${select.id}`}>
          {select.label}
        </span>
        {shownHint && (
          <span className="ui-mdpc__select-hint" title={shownHint}>
            {shownHint}
          </span>
        )}
      </span>
      <div
        ref={segRef}
        className="ui-mdpc__segmented"
        role="radiogroup"
        aria-labelledby={`${uid}-sel-${select.id}`}
        style={
          thumb
            ? {
                ["--x" as string]: `${thumb.x}px`,
                ["--y" as string]: `${thumb.y}px`,
                ["--w" as string]: `${thumb.w}px`,
                ["--h" as string]: `${thumb.h}px`,
              }
            : undefined
        }
        onKeyDown={onKeyDown}
      >
        <span ref={thumbRef} className="ui-mdpc__thumb" aria-hidden="true" />
        {select.choices.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={c.id === select.value}
            disabled={select.disabled}
            tabIndex={c.id === select.value ? 0 : -1}
            data-choice={c.id}
            className="ui-mdpc__seg-btn"
            onClick={() => {
              if (!select.disabled && c.id !== select.value) select.onChange(c.id);
            }}
            onPointerEnter={(e) => {
              if (e.pointerType === "mouse") {
                setHoveredId(c.id);
                onHint(`select:${select.id}:${c.id}`);
              }
            }}
            onFocus={() => {
              setHoveredId(c.id);
              onHint(`select:${select.id}:${c.id}`);
            }}
            onBlur={() => {
              setHoveredId(null);
              onHint(null);
            }}
          >
            {c.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ModelPicker({
  models,
  value,
  defaultValue,
  onChange,
  thinking,
  defaultThinking = false,
  onThinkingChange,
  webSearch,
  defaultWebSearch = false,
  onWebSearchChange,
  effort,
  defaultEffort = "medium",
  onEffortChange,
  open,
  defaultOpen = false,
  onOpenChange,
  align = "start",
  side = "bottom",
  className,
  efforts,
  effortLabel = "Effort",
  effortHint,
  effortUnavailable,
  effortUnavailableHint,
  effortSlot,
  ambientEffect,
  toggles,
  onToggle,
  selects,
  actions,
  triggerLead,
  triggerGlyph,
  hideTriggerGlyph = false,
  triggerLabel,
  triggerTitle,
  trigger,
  drawTrigger,
  rail,
  head,
  busy,
  idleCaption,
  fillList = false,
  order,
  fillOnly,
  cardKey,
  cardEnter,
  cardBody,
  triggerMorphKey,
  allowReselect = false,
  focusListToken,
  onFocusRail,
  hideTrigger = false,
  anchorRef,
  closeOnSelect = true,
  onDoublePick,
  onEnterConfirm,
  extraSettings,
  footerAction,
  sidePanel,
  onFlyOpenChange,
  closeFlyToken,
  onEscape,
  labels: ownLabels,
  listFooter,
  more = [],
  moreFilter,
  moreNote,
  moreOrder,
  searchMore = [],
  moreEmpty,
}: ModelPickerProps) {
  const labels = { ...defaultLabels, ...ownLabels };
  // Kettu: More models open in a second card beside the menu, with a search field
  const [flyOpen, setFlyOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [flyPointing, setFlyPointing] = useState(false);
  const q = query.trim().toLowerCase();
  // Kettu: an agent's own levels, or none for an agent without them
  const levels: { id: string; label: string; trigger?: false }[] = efforts ?? EFFORTS;
  const ownEffort = efforts !== undefined && efforts.length > 0;
  // The levels' ids, so the thumb is measured again when they change but not on every render
  const levelIds = levels.map((x) => x.id).join(" ");
  const uid = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const springRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const listFillRef = useRef<HTMLSpanElement>(null);
  const listFillShownRef = useRef(false);
  const flyListRef = useRef<HTMLDivElement>(null);
  const flyFillRef = useRef<HTMLSpanElement>(null);
  const flyFillShownRef = useRef(false);

  // Every value works on its own; pass the value and its callback to keep the truth outside
  const [innerValue, setInnerValue] = useState(defaultValue ?? models[0]?.id);
  const [innerThinking, setInnerThinking] = useState(defaultThinking);
  const [innerSearch, setInnerSearch] = useState(defaultWebSearch);
  const [innerEffort, setInnerEffort] = useState<ModelEffort>(defaultEffort);
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const [openGen, setOpenGen] = useState(0);
  const [fillLayoutGen, setFillLayoutGen] = useState(0);
  const [room, setRoom] = useState<number | null>(null);
  const chosenId = value ?? innerValue;
  const isThinking = thinking ?? innerThinking;
  const isSearching = webSearch ?? innerSearch;
  const effortNow = effort ?? innerEffort;
  const isOpen = open ?? innerOpen;
  useComposerMenuOpen(isOpen);

  // Kettu: fill-the-list-first promotes leading More models into the main list while the open menu keeps its height
  const modelIds = models.map((m) => m.id).join("\n");
  const moreIds = more.map((m) => m.id).join("\n");
  const fillSig = `${openGen}:${cardKey ?? ""}:${fillList ? 1 : 0}:${busy ? 1 : 0}:${cardBody ? 1 : 0}:${room ?? 0}:${fillLayoutGen}:${modelIds}:${moreIds}:${fillOnly?.join("\n") ?? ""}`;
  const [fillState, setFillState] = useState<ModelPickerFillState>({
    sig: "",
    count: 0,
    phase: "done",
  });
  const rawPromoted =
    fillList && isOpen && !busy && !cardBody && fillState.sig === fillSig ? fillState.count : 0;
  const adaptiveHeight =
    fillList && isOpen && !busy && !cardBody && more.length > 0 && fillState.sig === fillSig
      ? (fillState.targetHeight ?? null)
      : null;
  const { promoted, candidates, visibleModels, remainingMore } = applyModelPickerFill({
    models,
    more,
    fillList,
    promotedCount: rawPromoted,
    order,
    fillOnly,
  });
  const shownMore = listedInMore({
    // Kettu: a search looks through the whole menu, not only what the card leaves out
    models: q ? [...visibleModels, ...remainingMore] : remainingMore,
    order: moreOrder,
    // Kettu: with nothing left out, the card opens on what could be added
    searchMore: q || remainingMore.length === 0 ? searchMore : [],
    query: q,
    filter: moreFilter,
  });
  const hasMore = remainingMore.length > 0 || searchMore.length > 0;
  const anyRated = visibleModels.some(isRated);

  // Kettu: the chosen model may be one of More models; then no row of the list is checked
  const chosenFrom = models.concat(more, searchMore);
  const chosen = chosenFrom.find((m) => m.id === chosenId) ?? models[0];
  // Kettu: a value no row holds, such as another agent's model, checks no row
  const chosenIndex = visibleModels.findIndex((m) => m.id === chosenId);
  const startIndex = Math.max(0, chosenIndex);

  /** The row the arrows (or the pointer) are on, and whether someone is actually pointing at a row */
  // Kettu: another list or card, as another agent's models, is told by its key, so the same card's models can be read again
  const cardIdentity = cardKey ?? modelIds;
  const live = useLiveHighlight({
    list: `${openGen}\0${cardIdentity}`,
    keys: visibleModels.map((m) => m.id),
    start: startIndex,
  });
  const active = Math.max(0, live.active);
  const flyLive = useLiveHighlight({ list: `${flyOpen}\0${q}`, keys: shownMore.map((m) => m.id) });
  const [pointing, setPointing] = useState(false);
  /** A switch under the pointer or the focus – the last row then talks about it */
  /** Kettu: also `toggle:<id>`, `action:<id>` and `effort` */
  const [hint, setHint] = useState<string | null>(null);

  // Sync open/close state before layout effects run so controlled opens avoid a double fill pass.
  const [prevOpen, setPrevOpen] = useState(isOpen);
  if (prevOpen !== isOpen) {
    setPrevOpen(isOpen);
    if (isOpen) {
      setOpenGen((g) => g + 1);
      setPointing(false);
    } else {
      setHint(null);
      setFlyOpen(false);
      setFlyPointing(false);
      setQuery("");
    }
  }
  if (flyOpen && !hasMore) {
    setFlyOpen(false);
    setFlyPointing(false);
    setQuery("");
  }

  const safeActive =
    visibleModels.length === 0
      ? 0
      : pointing
        ? Math.min(active, visibleModels.length - 1)
        : chosenIndex >= 0
          ? chosenIndex
          : Math.min(active, visibleModels.length - 1);
  const lit = visibleModels[pointing ? safeActive : chosenIndex] ?? chosen;
  const safeFlyActive = Math.max(0, flyLive.active);
  const flyRow = flyOpen && flyPointing ? shownMore[safeFlyActive] : undefined;
  const activeRow = flyRow ?? lit;
  const isPointing = Boolean(flyRow) || pointing;

  /* ---------- Opening and closing ---------- */

  const setOpen = (next: boolean, focus?: "list" | "trigger") => {
    if (next !== isOpen) {
      setInnerOpen(next);
      onOpenChange?.(next);
    }
    // Focus only moves for people – a parent opening the menu through `open` leaves the focus where it is
    if (focus === "list") requestAnimationFrame(() => listRef.current?.focus({ preventScroll: true }));
    if (focus === "trigger") triggerRef.current?.focus({ preventScroll: true });
  };

  // Kettu: another list or card, as another agent's models, starts on its chosen row with More models shut
  const listedIds = useRef(cardIdentity);
  useEffect(() => {
    if (listedIds.current === cardIdentity) return;
    listedIds.current = cardIdentity;
    listFillShownRef.current = false;
    setPointing(false);
    setHint(null);
    setFlyOpen(false);
    setFlyPointing(false);
    setQuery("");
  }, [cardIdentity]);

  // Kettu: allow rail keyboard navigation to hand focus directly into the model list
  const lastFocusToken = useRef(focusListToken);
  useEffect(() => {
    if (!isOpen || focusListToken === undefined || focusListToken === lastFocusToken.current) {
      lastFocusToken.current = focusListToken;
      return;
    }
    lastFocusToken.current = focusListToken;
    if (visibleModels.length > 0) latest.current.point(startIndex);
    listRef.current?.focus({ preventScroll: true });
  }, [focusListToken, isOpen]);

  // Near the edge of the screen the menu slides in just enough to stay whole
  const popRef = useRef<HTMLDivElement>(null);
  const protectedContainer = useProtectedContainer();
  const ownerModalId = useHostModalLayerId();
  const useTopLayer = protectedContainer === null;
  const [layerId] = useState(() => nextTopLayerId("model-picker"));
  const topLayerActiveRef = useRef(false);
  const [anchorPos, setAnchorPos] = useState<{
    top: string;
    bottom: string;
    left: string;
    right: string;
  } | null>(null);
  const openMinHeightRef = useRef(0);
  const baselineHeightRef = useRef(0);
  const fillPhaseRef = useRef<ModelPickerFillState["phase"]>("done");
  const settledBudgetRef = useRef<{ pop: number; card: number; chrome: number } | null>(null);
  const [shift, setShift] = useState(0);
  // Kettu: the side the menu opens on, and the height it may take when neither side has room for all of it
  const [placedSide, setPlacedSide] = useState(side);
  const [lift, setLift] = useState(0);
  // Kettu: a switch's effect shows while the menu is open and the switch is on, and stays a moment to fade out
  const glowId = isOpen ? toggles?.find((t) => t.effect && t.on)?.id : undefined;
  const [glow, setGlow] = useState<{ id: string; leaving?: boolean } | null>(null);
  useEffect(() => {
    if (glowId) {
      setGlow({ id: glowId });
      return;
    }
    setGlow((g) => (g && !g.leaving ? { ...g, leaving: true } : g));
    const timer = window.setTimeout(() => setGlow(null), 420);
    return () => window.clearTimeout(timer);
  }, [glowId]);
  const [flySide, setFlySide] = useState<"right" | "left">("right");

  // Kettu: promote into the controlled host Top Layer while open (and through its close
  // transition) so the menu cleanly covers inline protected approval cards with zero idle exposure.
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!useTopLayer || !pop) return;
    if (isOpen) {
      topLayerActiveRef.current = true;
      activateTopLayer({ id: layerId, element: pop, tier: "popover", ownerId: ownerModalId });
      return;
    }
    if (!topLayerActiveRef.current) return;
    const timer = window.setTimeout(
      () => {
        topLayerActiveRef.current = false;
        deactivateTopLayer(layerId);
        setAnchorPos(null);
      },
      reduced() ? 0 : 240,
    );
    return () => window.clearTimeout(timer);
  }, [useTopLayer, isOpen, layerId, ownerModalId]);
  useEffect(
    () => () => {
      if (topLayerActiveRef.current) {
        topLayerActiveRef.current = false;
        deactivateTopLayer(layerId);
      }
    },
    [layerId],
  );

  useLayoutEffect(() => {
    if (!isOpen) return;
    const resolveAnchorEl = (): HTMLElement | null => {
      if (typeof anchorRef === "function") return anchorRef();
      if (anchorRef) return anchorRef.current;
      return triggerRef.current;
    };
    const measure = () => {
      const trigger = resolveAnchorEl()?.getBoundingClientRect();
      const width = popRef.current?.offsetWidth ?? 0;
      if (!trigger || !width) return;
      const { left: start, right: end, top: ceiling, bottom: floor } = shownBounds(rootRef.current);
      const left = align === "end" ? trigger.right - width : trigger.left;
      const margin = 12;
      // Measured at its full height, without the limit an earlier measure set
      const pop = popRef.current;
      const limit = pop?.style.getPropertyValue("--ui-mdpc-room") ?? "";
      pop?.style.removeProperty("--ui-mdpc-room");
      const height = pop?.offsetHeight ?? 0;
      const adapted = pop?.style.height ?? "";
      let baseHeight = height;
      if (adapted && pop) {
        pop.style.removeProperty("height");
        baseHeight = pop.offsetHeight;
        pop.style.setProperty("height", adapted);
      }
      if (limit) pop?.style.setProperty("--ui-mdpc-room", limit);
      const above = trigger.top - ceiling - 6 - margin;
      const below = floor - trigger.bottom - 6 - margin;
      // A menu a little taller than the room reaches into the margin rather than flip, staying 2px off the
      // edge so it adds no scroll to a scroller it sits in
      const reach = margin - 2;
      const fits = (side === "top" ? above : below) + reach >= baseHeight;
      const placed = fits ? side : side === "top" ? (below > above ? "bottom" : "top") : above > below ? "top" : "bottom";
      const avail = (placed === "top" ? above : below) + reach;
      // Taller still, it slides towards its trigger to stay whole; only a view too short for all of it scrolls it
      const span = floor - ceiling - 4;
      const over = height > avail ? Math.min(height, span) - avail : 0;
      setPlacedSide(placed);
      setLift(placed === "top" ? over : -over);
      setRoom(Math.max(baseHeight, height) > span ? Math.max(200, span) : null);
      const next =
        left < start + margin
          ? start + margin - left
          : left + width > end - margin
            ? Math.min(0, end - margin - (left + width))
            : 0;
      setShift(next);
      // The More models card (260px) goes right of the menu when it fits, else left; its row's chevron points there
      setFlySide(flySideFor(left + next, left + next + width, start, end, 260));
      if (useTopLayer) {
        const vw = document.documentElement.clientWidth || window.innerWidth;
        const vh = document.documentElement.clientHeight || window.innerHeight;
        const nextPos = {
          top: placed === "bottom" ? `${trigger.bottom + 6}px` : "auto",
          bottom: placed === "top" ? `${vh - trigger.top + 6}px` : "auto",
          left: align === "start" ? `${trigger.left}px` : "auto",
          right: align === "end" ? `${vw - trigger.right}px` : "auto",
        };
        setAnchorPos((prev) =>
          prev &&
          prev.top === nextPos.top &&
          prev.bottom === nextPos.bottom &&
          prev.left === nextPos.left &&
          prev.right === nextPos.right
            ? prev
            : nextPos,
        );
      }
    };
    let rafId = 0;
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target !== window && target !== document) {
        const trigger = resolveAnchorEl();
        if (!(target instanceof Node) || !trigger || !target.contains(trigger)) return;
      }
      scheduleMeasure();
    };
    measure();
    window.addEventListener("resize", scheduleMeasure);
    if (useTopLayer) window.addEventListener("scroll", onScroll, true);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", scheduleMeasure);
      if (useTopLayer) window.removeEventListener("scroll", onScroll, true);
    };
  }, [isOpen, useTopLayer, align, side, levelIds, cardKey, busy, cardBody, modelIds, adaptiveHeight]);

  // Kettu: adaptive popover height + fill-the-list-first promotion from More models
  const hasRail = Boolean(rail);
  const nextOverflowModel = candidates[0];
  const fillsAll = candidates.length === remainingMore.length;
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!isOpen) {
      openMinHeightRef.current = 0;
      baselineHeightRef.current = 0;
      settledBudgetRef.current = null;
      fillPhaseRef.current = "done";
      if (pop) pop.style.minHeight = "";
      return;
    }
    if (!pop) return;
    const card = cardRef.current;
    const list = listRef.current;
    const listOverflow = list ? Math.max(0, list.scrollHeight - list.clientHeight) : 0;
    const cardSelfOverflow = card ? Math.max(0, card.scrollHeight - card.clientHeight) : 0;
    const cardOverflow = listOverflow > 1 || cardSelfOverflow > 1;
    const overflowHeight = cardOverflow ? listOverflow + cardSelfOverflow : 0;

    if (!fillList || busy || cardBody || more.length === 0) {
      settledBudgetRef.current = null;
      fillPhaseRef.current = "done";
      if (hasRail) {
        const nextMin = Math.max(openMinHeightRef.current, pop.offsetHeight);
        openMinHeightRef.current = nextMin;
        pop.style.minHeight = `min(${nextMin}px, var(--ui-mdpc-room, ${nextMin}px))`;
      }
      return;
    }

    if (pop.offsetHeight <= 0) return;

    if (fillState.sig !== fillSig) {
      settledBudgetRef.current = null;
      const base = Math.max(openMinHeightRef.current, pop.offsetHeight);
      if (hasRail) {
        openMinHeightRef.current = base;
        pop.style.minHeight = `min(${base}px, var(--ui-mdpc-room, ${base}px))`;
      }
      baselineHeightRef.current = pop.offsetHeight;
    }

    const rowHeight = measureFillRowHeight(list, nextOverflowModel, anyRated);
    const springHeight = measureSpringHeight(pop, springRef.current);
    // The More models row only goes away when the fill may take every model under it
    const moreHeight = fillsAll ? (moreRef.current?.offsetHeight ?? 0) : 0;
    const bounds = shownBounds(rootRef.current);
    const maxHeight = room ?? Math.max(200, Math.floor(bounds.bottom - bounds.top - 4));
    const minHeight = measureRailMinHeight(pop, card, hasRail);

    const next = nextModelPickerFillState({
      state: fillState,
      sig: fillSig,
      promoted,
      remainingMoreCount: candidates.length,
      spareHeight: springHeight,
      moreHeight,
      popHeight: pop.offsetHeight,
      baselineHeight: baselineHeightRef.current,
      cardOverflow,
      overflowHeight,
      rowHeight,
      adaptHeight: true,
      maxHeight,
      minHeight,
    });
    if (next) {
      if (next.targetHeight != null) {
        pop.style.minHeight = "";
      } else if (hasRail && openMinHeightRef.current > 0) {
        const keep = openMinHeightRef.current;
        pop.style.minHeight = `min(${keep}px, var(--ui-mdpc-room, ${keep}px))`;
      }
      fillPhaseRef.current = next.phase;
      setFillState(next);
      return;
    }
    fillPhaseRef.current = "done";
    settledBudgetRef.current = {
      pop: pop.clientHeight,
      card: card?.clientHeight ?? 0,
      chrome: measureCardChromeHeight(card, list, moreRef.current, springRef.current),
    };
    if (adaptiveHeight != null) {
      pop.style.minHeight = "";
    } else if (hasRail) {
      const nextMin = Math.max(openMinHeightRef.current, pop.offsetHeight);
      openMinHeightRef.current = nextMin;
      pop.style.minHeight = `min(${nextMin}px, var(--ui-mdpc-room, ${nextMin}px))`;
    }
  }, [
    isOpen,
    hasRail,
    fillList,
    busy,
    cardBody,
    more.length,
    room,
    fillSig,
    fillState,
    promoted,
    adaptiveHeight,
    candidates.length,
    fillsAll,
    anyRated,
    nextOverflowModel,
  ]);

  const hasCustomSettings = Boolean(
    effortSlot ||
      ownEffort ||
      effortUnavailable ||
      extraSettings ||
      (selects?.length ?? 0) > 0 ||
      (toggles?.length ?? 0) > 0 ||
      (actions?.length ?? 0) > 0,
  );

  // Re-measure fill capacity if rail, viewport clamp, or bottom settings height changes after settling.
  useEffect(() => {
    if (!isOpen || !fillList || busy || cardBody || more.length === 0) return;
    if (typeof ResizeObserver === "undefined") return;
    const pop = popRef.current;
    const card = cardRef.current;
    if (!pop || !card) return;
    let rafId = 0;
    const check = () => {
      rafId = 0;
      if (fillPhaseRef.current !== "done") return;
      const settled = settledBudgetRef.current;
      if (!settled) return;
      const nextPop = pop.clientHeight;
      const nextCard = card.clientHeight;
      const nextChrome = measureCardChromeHeight(card, listRef.current, moreRef.current, springRef.current);
      if (
        Math.abs(nextPop - settled.pop) >= 2 ||
        Math.abs(nextCard - settled.card) >= 2 ||
        Math.abs(nextChrome - settled.chrome) >= 2
      ) {
        settledBudgetRef.current = null;
        setFillLayoutGen((g) => g + 1);
      }
    };
    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(check);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(pop);
    observer.observe(card);
    if (settingsRef.current) observer.observe(settingsRef.current);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [isOpen, fillList, busy, cardBody, more.length, cardKey, hasCustomSettings]);

  // Kettu: glide the trigger to its new width when a pick changes what it shows
  const lastTriggerWidthRef = useRef(0);
  const morphingRef = useRef(false);
  const morphTimerRef = useRef(0);
  const prevMorphKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const trig = triggerRef.current;
    if (!trig) return;
    lastTriggerWidthRef.current = trig.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (shouldRecordTriggerWidth(morphingRef.current, trig.offsetWidth)) {
        lastTriggerWidthRef.current = trig.offsetWidth;
      }
    });
    observer.observe(trig);
    return () => {
      observer.disconnect();
      window.clearTimeout(morphTimerRef.current);
      morphingRef.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    const trig = triggerRef.current;
    if (!trig) return;
    const clearMorph = () => {
      window.clearTimeout(morphTimerRef.current);
      trig.style.width = "";
      trig.removeAttribute("data-morph");
      morphingRef.current = false;
    };
    const plan = planTriggerWidthMorph({
      prevKey: prevMorphKeyRef.current,
      nextKey: triggerMorphKey,
      reducedMotion: reduced(),
      lastWidth: lastTriggerWidthRef.current,
      currentWidth: trig.offsetWidth,
      measureTargetWidth: () => {
        clearMorph();
        const out = Array.from(trig.querySelectorAll<HTMLElement>(".ui-mdpc__swap-item[data-out]"));
        out.forEach((el) => {
          el.style.display = "none";
        });
        const measured = trig.offsetWidth;
        out.forEach((el) => {
          el.style.display = "";
        });
        return measured;
      },
    });
    prevMorphKeyRef.current = triggerMorphKey;
    if (plan.kind === "noop") return;
    if (plan.kind === "seed") {
      lastTriggerWidthRef.current = plan.nextWidth;
      return;
    }
    if (plan.kind === "reset") {
      clearMorph();
      lastTriggerWidthRef.current = plan.nextWidth;
      return;
    }
    morphingRef.current = true;
    trig.style.width = `${plan.from}px`;
    trig.setAttribute("data-morph", "");
    void trig.offsetWidth;
    trig.style.width = `${plan.to}px`;
    morphTimerRef.current = window.setTimeout(() => {
      trig.style.width = "";
      trig.removeAttribute("data-morph");
      morphingRef.current = false;
      lastTriggerWidthRef.current = trig.offsetWidth;
    }, 300);
  }, [triggerMorphKey]);

  // Kettu: glide one shared fill layer behind the hovered/keyboard-active model row
  useLayoutEffect(() => {
    const fill = listFillRef.current;
    if (!fill) return;
    if (!isOpen || !pointing) {
      fill.style.opacity = "0";
      listFillShownRef.current = false;
      if (!isOpen) {
        // Left low in a longer list, it would make a shorter one scroll and stop the fill
        fill.setAttribute("data-glide", "false");
        fill.style.transform = "";
        fill.style.height = "0";
      }
      return;
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-opt-index="${safeActive}"]`);
    if (!row) {
      fill.style.opacity = "0";
      listFillShownRef.current = false;
      return;
    }
    fill.setAttribute("data-glide", String(listFillShownRef.current && !reduced()));
    fill.style.transform = `translate(${row.offsetLeft}px, ${row.offsetTop}px)`;
    fill.style.width = `${row.offsetWidth}px`;
    fill.style.height = `${row.offsetHeight}px`;
    fill.style.opacity = "1";
    listFillShownRef.current = true;
  }, [isOpen, pointing, safeActive, cardKey, visibleModels.length, promoted]);

  // While open, a press outside closes it
  useEffect(() => {
    if (!isOpen) return;
    const down = (e: globalThis.PointerEvent) => {
      const origin = eventOriginTarget(e);
      if (origin instanceof Element && origin.closest("[data-kettu-keep-picker-open]")) return;
      if (!eventTargetsContainer(e, rootRef.current)) setOpen(false);
    };
    document.addEventListener("pointerdown", down);
    return () => document.removeEventListener("pointerdown", down);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const focusInside = () => rootRef.current?.contains(activeElementInRoot(rootRef.current)) ?? false;

  /* ---------- Changing things ---------- */

  const pickModel = (m: PickerModel | undefined, commit = false) => {
    if (!m) return;
    if (m.disabled) {
      m.action?.onSelect?.();
      return;
    }
    setInnerValue(m.id);
    if (allowReselect || m.id !== chosenId) onChange?.(m.id);
    if (commit) {
      onDoublePick?.(m.id);
      return;
    }
    if (closeOnSelect) {
      setOpen(false, focusInside() ? "trigger" : undefined);
    }
  };
  const pick = (index: number) => pickModel(visibleModels[index], false);
  const doublePick = (index: number) => pickModel(visibleModels[index], true);

  /* ---------- Kettu: the More models card ---------- */

  const moreRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const flyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const flyTimer = useRef(0);
  const [flyTop, setFlyTop] = useState(0);
  const [flyNudge, setFlyNudge] = useState(0);
  const [flyRoom, setFlyRoom] = useState<number | null>(null);
  const openFly = (focus: boolean) => {
    window.clearTimeout(flyTimer.current);
    if (!flyOpen) {
      setFlyPointing(true);
      setFlyRoom(null);
    }
    setFlyOpen(true);
    onFlyOpenChange?.(true);
    if (focus) requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  };
  const closeFly = (focusRow?: boolean) => {
    window.clearTimeout(flyTimer.current);
    setFlyOpen(false);
    onFlyOpenChange?.(false);
    setFlyPointing(false);
    setFlyRoom(null);
    flyFillShownRef.current = false;
    setQuery("");
    if (focusRow) moreBtnRef.current?.focus({ preventScroll: true });
  };
  const lastCloseFlyToken = useRef(closeFlyToken);
  useEffect(() => {
    if (closeFlyToken === undefined || closeFlyToken === lastCloseFlyToken.current) {
      lastCloseFlyToken.current = closeFlyToken;
      return;
    }
    lastCloseFlyToken.current = closeFlyToken;
    if (flyOpen) closeFly();
  });
  // Pointing opens it after a beat and leaving closes it after a longer one, so the pointer can cross the gap
  const openFlySoon = () => {
    window.clearTimeout(flyTimer.current);
    flyTimer.current = window.setTimeout(() => openFly(false), 90);
  };
  const closeFlySoon = () => {
    window.clearTimeout(flyTimer.current);
    flyTimer.current = window.setTimeout(() => {
      if (!flyRef.current?.contains(activeElementInRoot(flyRef.current))) closeFly();
    }, 220);
  };
  useEffect(() => () => window.clearTimeout(flyTimer.current), []);
  const flyWidths = useFlyWidths(flyRef, flyListRef, flyOpen, `${cardKey ?? ""}\n${remainingMore.map((m) => m.id).join("\n")}`);
  const [flyFit, setFlyFit] = useState<{ width: number; rated: boolean } | null>(null);
  // Beside the menu on the side with room, aligned with the More models row, allowed to rise above
  // a compact menu, clamped within the viewport/clipping container, and capped via --ui-mdpc-fly-room
  useLayoutEffect(() => {
    if (!flyOpen) return;
    const position = () => {
      const pop = popRef.current;
      const card = cardRef.current;
      const row = moreRef.current;
      const fly = flyRef.current;
      if (!pop || !card || !row || !fly) return;
      const box = pop.getBoundingClientRect();
      const { left: start, right: end, top: ceiling, bottom: floor } = shownBounds(rootRef.current);
      const minWidth = flyWidths?.minWidth ?? fly.offsetWidth;
      const placed = flySideFor(box.left, box.right, start, end, minWidth);
      const sideRoom = placed === "right" ? end - 12 - (box.right + 6) : box.left - 6 - (start + 12);
      const fit = flyWidths ? computeFlyoutWidth({ ...flyWidths, room: sideRoom, span: end - start - 24 }) : null;
      const width = fit?.width ?? fly.offsetWidth;
      setFlyFit((prev) => (prev?.width === fit?.width && prev?.rated === fit?.rated ? prev : fit));
      const nextNudge =
        placed === "right"
          ? Math.min(0, end - 12 - (box.right + 6 + width))
          : Math.max(0, start + 12 - (box.left - 6 - width));

      const flyList = flyListRef.current;
      const prevListScrollTop = flyList?.scrollTop ?? 0;
      const prevRoom = fly.style.getPropertyValue("--ui-mdpc-fly-room");
      if (prevRoom) fly.style.removeProperty("--ui-mdpc-fly-room");
      const naturalFlyHeight = fly.offsetHeight;
      const naturalListHeight = flyList?.offsetHeight ?? 0;
      if (prevRoom) {
        fly.style.setProperty("--ui-mdpc-fly-room", prevRoom);
        if (flyList && flyList.scrollTop !== prevListScrollTop) {
          flyList.scrollTop = prevListScrollTop;
        }
      }

      const vertical = computeFlyoutVerticalLayout({
        cardOffsetTop: card.offsetTop,
        rowOffsetTop: row.offsetTop,
        cardScrollTop: card.scrollTop,
        popHeight: pop.offsetHeight,
        popTop: box.top,
        naturalFlyHeight,
        naturalListHeight,
        ceiling,
        floor,
      });

      setFlySide((prev) => (prev === placed ? prev : placed));
      setFlyNudge((prev) => (prev === nextNudge ? prev : nextNudge));
      setFlyRoom((prev) => (prev === vertical.listRoom ? prev : vertical.listRoom));
      setFlyTop((prev) => (prev === vertical.top ? prev : vertical.top));
    };

    let rafId = 0;
    const schedulePosition = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        position();
      });
    };
    const onPopTransitionEnd = (event: TransitionEvent) => {
      if (event.target === popRef.current && event.propertyName === "transform") {
        position();
      }
    };

    position();
    const card = cardRef.current;
    const pop = popRef.current;
    card?.addEventListener("scroll", position, { passive: true });
    window.addEventListener("resize", schedulePosition);
    pop?.addEventListener("transitionend", onPopTransitionEnd);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      card?.removeEventListener("scroll", position);
      window.removeEventListener("resize", schedulePosition);
      pop?.removeEventListener("transitionend", onPopTransitionEnd);
    };
  }, [flyOpen, query, promoted, shownMore.length, moreNote, cardKey, room, lift, shift, placedSide, anchorPos, flyWidths, flyFit]);
  // Kettu: glide one shared fill layer behind the hovered/keyboard-active row in More models
  useLayoutEffect(() => {
    const fill = flyFillRef.current;
    if (!fill) return;
    if (!flyOpen || !flyPointing) {
      fill.style.opacity = "0";
      flyFillShownRef.current = false;
      return;
    }
    const row = flyListRef.current?.querySelector<HTMLElement>(`[data-fly-index="${safeFlyActive}"]`);
    if (!row) {
      fill.style.opacity = "0";
      flyFillShownRef.current = false;
      return;
    }
    fill.setAttribute("data-glide", String(flyFillShownRef.current && !reduced()));
    fill.style.transform = `translate(${row.offsetLeft}px, ${row.offsetTop}px)`;
    fill.style.width = `${row.offsetWidth}px`;
    fill.style.height = `${row.offsetHeight}px`;
    fill.style.opacity = "1";
    flyFillShownRef.current = true;
  }, [flyOpen, flyPointing, safeFlyActive, query, shownMore.length, flyFit]);
  const onFlyKey = (e: KeyboardEvent) => {
    const n = shownMore.length;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFly(true);
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
      e.preventDefault();
      setFlyPointing(true);
      flyLive.highlight((safeFlyActive + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (flyLive.takeLost()) return;
      const target = shownMore[safeFlyActive];
      if (!closeOnSelect && target && !target.disabled) {
        pickModel(target, false);
        onEnterConfirm?.(target.id);
      } else {
        pickModel(target);
      }
    }
  };
  const toggleThinking = () => {
    setInnerThinking(!isThinking);
    onThinkingChange?.(!isThinking);
  };
  const toggleSearch = () => {
    setInnerSearch(!isSearching);
    onWebSearchChange?.(!isSearching);
  };
  const chooseEffort = (next: ModelEffort) => {
    setInnerEffort(next);
    if (next !== effortNow) onEffortChange?.(next);
  };

  // The rows get stable handlers, so pointing at one row re-renders only the rows that change
  const latest = useRef({ point: (_i: number) => {}, pick: (_i: number) => {}, doublePick: (_i: number) => {}, pickId: (_id: string) => {} });
  latest.current.point = (i: number) => {
    live.highlight(i);
    setPointing(true);
  };
  latest.current.pick = (i: number) => pick(i);
  latest.current.doublePick = (i: number) => doublePick(i);
  latest.current.pickId = (id: string) => pickModel(chosenFrom.find((m) => m.id === id));
  const onPoint = useCallback((i: number) => latest.current.point(i), []);
  const onPick = useCallback((i: number) => latest.current.pick(i), []);
  const onOptionDoublePick = useCallback((i: number) => latest.current.doublePick(i), []);
  const onPickId = useCallback((id: string) => latest.current.pickId(id), []);

  // A long list scrolls – the row the arrows are on stays in view
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-opt-index="${safeActive}"]`) ?? undefined;
    if (!isOpen || !list || !row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  }, [safeActive, isOpen, cardKey]);

  // Keep the keyboard-selected row in More models scrolled into view
  useEffect(() => {
    const list = flyListRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-fly-index="${safeFlyActive}"]`) ?? undefined;
    if (!flyOpen || !flyPointing || !list || !row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  }, [safeFlyActive, flyOpen, flyPointing, query]);

  /* ---------- Keyboard ---------- */

  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true, "list");
    }
  };
  const onListKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowLeft" && onFocusRail) {
      e.preventDefault();
      setPointing(false);
      onFocusRail();
      return;
    }
    const n = visibleModels.length;
    if (!n) return;
    const move = (to: number) => {
      e.preventDefault();
      live.highlight(((to % n) + n) % n);
      setPointing(true);
    };
    if (e.key === "ArrowDown") {
      move(pointing ? safeActive + 1 : chosenIndex >= 0 ? chosenIndex + 1 : 0);
    } else if (e.key === "ArrowUp") {
      move(pointing ? safeActive - 1 : chosenIndex >= 0 ? chosenIndex - 1 : n - 1);
    } else if (e.key === "Home") move(0);
    else if (e.key === "End") move(n - 1);
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if ((pointing || chosenIndex < 0) && live.takeLost()) return;
      const idx = pointing ? safeActive : chosenIndex >= 0 ? chosenIndex : 0;
      const target = visibleModels[idx];
      if (!closeOnSelect && e.key === "Enter" && target && !target.disabled) {
        pickModel(target, false);
        onEnterConfirm?.(target.id);
      } else {
        pick(idx);
      }
    }
  };
  // The fill sits under the chosen level – the levels are as wide as their words, so it is measured
  const segRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const [thumb, setThumb] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const prevEffortContext = useRef<string>("");
  useLayoutEffect(() => {
    const seg = segRef.current;
    if (!seg) return;
    const context = `${isOpen ? "1" : "0"}:${isThinking ? "1" : "0"}:${cardKey ?? ""}:${levelIds}`;
    const instant = prevEffortContext.current !== context;
    prevEffortContext.current = context;
    let raf = 0;
    const measure = (snap: boolean) => {
      const btn = Array.from(seg.querySelectorAll<HTMLElement>("[data-effort]")).find(
        (el) => el.dataset.effort === effortNow,
      );
      const next = btn ? { x: btn.offsetLeft, y: btn.offsetTop, w: btn.offsetWidth, h: btn.offsetHeight } : null;
      const thumbEl = thumbRef.current;
      if (snap && thumbEl && next) {
        thumbEl.style.transition = "none";
        seg.style.setProperty("--x", `${next.x}px`);
        seg.style.setProperty("--y", `${next.y}px`);
        seg.style.setProperty("--w", `${next.w}px`);
        seg.style.setProperty("--h", `${next.h}px`);
        void thumbEl.offsetWidth;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => thumbEl.style.removeProperty("transition"));
      }
      setThumb(next);
    };
    measure(instant);
    const observer = new ResizeObserver(() => measure(true));
    observer.observe(seg);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [effortNow, isOpen, isThinking, levelIds, cardKey]);
  const onEffortKey = (e: KeyboardEvent) => {
    const i = levels.findIndex((x) => x.id === effortNow);
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = levels[(i + step + levels.length) % levels.length];
    chooseEffort(next.id);
    Array.from(segRef.current?.querySelectorAll<HTMLElement>("[data-effort]") ?? [])
      .find((el) => el.dataset.effort === next.id)
      ?.focus();
  };
  const onRootKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !isOpen) return;
    e.stopPropagation();
    if (onEscape?.()) return;
    setOpen(false, hideTrigger ? undefined : "trigger");
  };

  /* ---------- What the last row says ---------- */

  const factor = (isThinking ? THINK_FACTOR[effortNow] : 1) ?? 1;
  const litLatency = finite(activeRow?.latencyMs);
  const litPrice = finite(activeRow?.pricePerM);
  const latency = (litLatency ?? 0) * factor;
  const price = litPrice ?? 0;
  const rolled = useRolling({ latency, price }, 560);
  const hasStats = litLatency !== undefined || litPrice !== undefined;

  let caption: ReactNode;
  let captionKey: string;
  let spoken: string;
  const pointedToggle = toggles?.find((t) => hint === `toggle:${t.id}`);
  const pointedAction = actions?.find((a) => hint === `action:${a.id}` && a.hint);
  const pointedSelect = (() => {
    if (!hint?.startsWith("select:") || !selects) return null;
    const rest = hint.slice("select:".length);
    const sep = rest.indexOf(":");
    const selectId = sep >= 0 ? rest.slice(0, sep) : rest;
    const choiceId = sep >= 0 ? rest.slice(sep + 1) : null;
    const found = selects.find((s) => s.id === selectId);
    if (!found) return null;
    const choice = found.choices.find((c) => c.id === (choiceId ?? found.value));
    const text = choice?.hint ?? found.hint ?? choice?.label ?? found.label;
    return { key: `select-${found.id}-${choice?.id ?? found.value}`, text };
  })();
  if (busy) {
    caption = busy;
    captionKey = "busy";
    spoken = busy;
  } else if (pointedAction?.hint) {
    caption = pointedAction.hint;
    captionKey = `action-${pointedAction.id}`;
    spoken = pointedAction.hint;
  } else if (pointedSelect) {
    caption = pointedSelect.text;
    captionKey = pointedSelect.key;
    spoken = pointedSelect.text;
  } else if (pointedToggle) {
    caption = pointedToggle.hint ?? pointedToggle.label;
    captionKey = `toggle-${pointedToggle.id}-${pointedToggle.on}`;
    spoken = caption as string;
  } else if (hint === "effort" && effortHint) {
    caption = effortHint;
    captionKey = "effort";
    spoken = effortHint;
  } else if (hint === "effortUnavailable" && (effortUnavailableHint || effortUnavailable)) {
    const text = effortUnavailableHint ?? effortUnavailable ?? "";
    caption = text;
    captionKey = "effort-unavailable";
    spoken = text;
  } else if (hint === "search") {
    caption = isSearching ? "Looks things up on the web when it helps" : "Answers from what it already knows";
    captionKey = `search-${isSearching}`;
    spoken = caption as string;
  } else if (idleCaption && !isPointing) {
    caption = idleCaption;
    captionKey = `idle-${idleCaption}`;
    spoken = idleCaption;
  } else if (!hasStats) {
    const plain = flyRow
      ? (flyRow.flyCaption ?? flyRow.caption ?? flyRow.description ?? flyRow.name)
      : (activeRow?.caption ?? activeRow?.description ?? activeRow?.name ?? "");
    caption = plain;
    captionKey = flyRow ? `fly-${flyRow.id}` : `plain-${activeRow?.id}`;
    spoken = activeRow
      ? plain && plain !== activeRow.name
        ? `${activeRow.name}: ${plain}`
        : activeRow.name
      : "";
  } else {
    const parts: ReactNode[] = [];
    const words: string[] = [];
    if (litLatency !== undefined) {
      parts.push(<span key="l">~<b>{seconds(rolled.latency ?? latency)}</b> first token</span>);
      words.push(`about ${seconds(latency)} to the first token`);
    }
    if (litPrice !== undefined) {
      parts.push(<span key="p"><b>{dollars(rolled.price ?? price, price)}</b> / M tokens</span>);
      words.push(`${dollars(price, price)} per million tokens`);
    }
    caption = parts.flatMap((p, i) => (i ? [<span key={`d${i}`} className="ui-mdpc__dot"> · </span>, p] : [p]));
    // One key for every model with numbers – the numbers roll instead of the line swapping
    captionKey = "stats";
    spoken = `${activeRow?.name ?? ""}: ${words.join(", ")}`;
  }

  // Ids by position – a model id may hold spaces or slashes, which an element id can't
  const activeId = visibleModels[safeActive] ? `${uid}-opt-${safeActive}` : undefined;
  const toggleButtons = (toggles ?? []).map((t) => (
    <button
      key={t.id}
      type="button"
      role="switch"
      aria-checked={t.on}
      disabled={t.disabled}
      className="ui-mdpc__toggle"
      onClick={() => onToggle?.(t.id, !t.on)}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHint(`toggle:${t.id}`)}
      onPointerLeave={() => setHint(null)}
      onFocus={() => setHint(`toggle:${t.id}`)}
      onBlur={() => setHint(null)}
    >
      <span className="ui-mdpc__toggle-icon">{t.icon ?? <ThinkIcon />}</span>
      <span className="ui-mdpc__toggle-label">{t.on && t.onLabel ? t.onLabel : t.label}</span>
      <span className="ui-mdpc__switch" aria-hidden="true" />
    </button>
  ));

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      className="ui-mdpc__trigger"
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      aria-controls={`${uid}-menu`}
      title={triggerTitle}
      aria-label={
        triggerLabel ??
        `${labels.model}: ${chosen?.name ?? "none"}${isThinking ? ", extended thinking" : ""}${(toggles ?? [])
          .filter((t) => t.flag && t.on)
          .map((t) => `, ${t.label}`)
          .join("")}${(selects ?? [])
          .flatMap((s) => {
            const active = s.choices.find((c) => c.id === s.value && c.trigger);
            return active ? [`, ${active.label}`] : [];
          })
          .join("")}`
      }
      onClick={() => setOpen(!isOpen, isOpen ? undefined : "list")}
      onKeyDown={onTriggerKey}
    >
      {triggerLead}
      {trigger ?? (
        <>
          {!hideTriggerGlyph &&
            (triggerGlyph !== undefined ? (
              triggerGlyph && (
                <span className="ui-mdpc__glyph" aria-hidden="true">
                  {triggerGlyph}
                </span>
              )
            ) : (
              chosen && <Glyph model={chosen} />
            ))}
          <span className="ui-mdpc__name" title={triggerTitle ? undefined : chosen?.name}>
            <Swap id={chosen?.id ?? "none"}>{chosen?.name ?? labels.choose}</Swap>
          </span>
          {/* Kettu: a switch's icon unfolds like the bulb while it is on */}
          {toggles
            ?.filter((t) => t.flag)
            .map((t) => (
              <span key={t.id} className="ui-mdpc__flag" data-on={t.on ? "" : undefined} aria-hidden="true">
                <span>{t.icon ?? <ThinkIcon />}</span>
              </span>
            ))}
          {/* Kettu: a concise badge for an active segmented choice, such as Fast or Ultrafast */}
          {selects?.map((s) => {
            const activeChoice = s.choices.find((c) => c.id === s.value && c.trigger);
            return (
              <span
                key={s.id}
                className="ui-mdpc__unfold"
                data-on={activeChoice ? "" : undefined}
                aria-hidden="true"
              >
                <span className="ui-mdpc__unfold-inner">
                  <span className="ui-mdpc__badge" data-tone={activeChoice?.tone ?? "accent"}>
                    {activeChoice?.icon}
                    <span>{activeChoice?.label ?? ""}</span>
                  </span>
                </span>
              </span>
            );
          })}
          {/* Kettu: the agent's level in use, so it is never a guess */}
          {ownEffort && levels.find((x) => x.id === effortNow && x.trigger !== false)?.label && (
            <span className="ui-mdpc__detail">
              <Swap id={effortNow}>{levels.find((x) => x.id === effortNow)?.label}</Swap>
            </span>
          )}
          {/* Kettu: a switch the agent marks shows its name while on */}
          {toggles
            ?.filter((t) => t.indicator)
            .map((t) => (
              <span key={t.id} className="ui-mdpc__unfold" data-on={t.on ? "" : undefined} aria-hidden="true">
                <span className="ui-mdpc__detail">· {t.on && t.onLabel ? t.onLabel : t.label}</span>
              </span>
            ))}
          {/* A small bulb unfolds next to the name while extended thinking is on */}
          <span className="ui-mdpc__flag" data-on={isThinking ? "" : undefined} aria-hidden="true">
            <span>
              <ThinkIcon />
            </span>
          </span>
        </>
      )}
      <ChevronIcon />
    </button>
  );

  return (
    <div
      ref={rootRef}
      className={["ui-mdpc", className].filter(Boolean).join(" ")}
      data-open={isOpen ? "" : undefined}
      data-align={align}
      data-side={placedSide}
      onKeyDown={onRootKey}
      onBlur={(e) => {
        if (!isOpen || !e.relatedTarget) return;
        if (e.relatedTarget instanceof Element && e.relatedTarget.closest("[data-kettu-keep-picker-open]")) return;
        if (!rootRef.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <style href="ui-model-picker-clean" precedence="default">
        {css}
      </style>

      {!hideTrigger && (drawTrigger ? drawTrigger(triggerButton) : triggerButton)}

      <div
        id={`${uid}-menu`}
        ref={popRef}
        popover={useTopLayer ? "manual" : undefined}
        data-kettu-top-layer={useTopLayer ? "popover" : undefined}
        className="ui-mdpc__pop"
        data-overlay-layer={isOpen ? "" : undefined}
        data-tight={room ? "" : undefined}
        style={
          (useTopLayer && anchorPos) || shift || lift || room || adaptiveHeight
            ? ({
                ...(useTopLayer && anchorPos ? anchorPos : {}),
                ...(shift || lift ? { translate: `${shift}px ${lift}px` } : {}),
                ...(room ? { "--ui-mdpc-room": `${room}px` } : {}),
                ...(adaptiveHeight ? { height: `${adaptiveHeight}px` } : {}),
              } as CSSProperties)
            : undefined
        }
        role="dialog"
        aria-label={labels.settings}
        inert={!isOpen}
        data-rail={rail ? "" : undefined}
      >
        {rail}
        {ambientEffect && (
          <div className="ui-mdpc__glow ui-mdpc__glow--ambient" aria-hidden="true">
            {ambientEffect}
          </div>
        )}
        {glow && (
          <div className="ui-mdpc__glow" data-leaving={glow.leaving ? "" : undefined} aria-hidden="true">
            {toggles?.find((t) => t.id === glow.id)?.effect}
          </div>
        )}
        <div
          ref={cardRef}
          key={cardKey}
          className="ui-mdpc__card"
          data-enter={cardEnter && !reduced() ? cardEnter : undefined}
        >
          <div className="ui-mdpc__head">
            {typeof head === "function"
              ? head(activeRow, isPointing, anyRated)
              : (head ?? <span>{labels.model}</span>)}
            {/* Kettu: no model rated, no columns – and no "Varies" on every row */}
            {!head && anyRated && (
              <StrengthColumns labels={labels} />
            )}
          </div>

          {cardBody ? (
            cardBody
          ) : (
            <>
              {visibleModels.length === 0 && !busy && <div className="ui-mdpc__empty">{labels.noModels}</div>}
              {/* Kettu: placeholders in the rows' place while the models are read */}
              {busy && (
                <div className="ui-mdpc__list" aria-busy="true">
                  {[96, 128, 80].map((w) => (
                    <div key={w} className="ui-mdpc__option ui-mdpc__skel" aria-hidden="true">
                      <span className="ui-mdpc__text">
                        <span className="ui-mdpc__skel-line" style={{ width: w }} />
                        <span className="ui-mdpc__skel-line ui-mdpc__skel-line--desc" style={{ width: w + 60 }} />
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div
                ref={listRef}
                hidden={!!busy}
                className="ui-mdpc__list"
                role="listbox"
                aria-label={labels.model}
                tabIndex={0}
                aria-activedescendant={isOpen ? activeId : undefined}
                data-pointing={pointing ? "" : undefined}
                data-unrated={anyRated ? undefined : ""}
                onKeyDown={onListKey}
                onPointerLeave={() => setPointing(false)}
                onPointerEnter={() => flyOpen && closeFlySoon()}
              >
                <span ref={listFillRef} className="ui-mdpc__fill" aria-hidden="true" />
                {visibleModels.map((m, i) => (
                  <Fragment key={m.id}>
                    {m.separated && i > 0 && <div className="ui-mdpc__sep" aria-hidden="true" />}
                    {fillOnly && promoted > 0 && i === models.length && (
                      <div className="ui-mdpc__fly-group" role="presentation">
                        {labels.recent}
                      </div>
                    )}
                    <Option
                      model={m}
                      index={i}
                      optionId={`${uid}-opt-${i}`}
                      selected={i === chosenIndex}
                      active={i === safeActive}
                      lit={m.id === lit?.id}
                      labels={labels}
                      onPoint={onPoint}
                      onPick={onPick}
                      onPickId={onPickId}
                      onDoublePick={onDoublePick ? onOptionDoublePick : undefined}
                    />
                  </Fragment>
                ))}
              </div>
              {!busy && (typeof listFooter === "function" ? listFooter(hasMore) : listFooter)}
              {hasMore && (
                <div ref={moreRef} className="ui-mdpc__more">
                  <button
                    ref={moreBtnRef}
                    type="button"
                    className="ui-mdpc__more-btn"
                    aria-haspopup="dialog"
                    aria-expanded={flyOpen}
                    data-open={flyOpen ? "" : undefined}
                    data-side={flySide}
                    onClick={() => (flyOpen ? closeFly() : openFly(true))}
                    onPointerEnter={(e) => e.pointerType === "mouse" && openFlySoon()}
                    onPointerLeave={closeFlySoon}
                    onKeyDown={(e) => {
                      const toward = flySide === "right" ? "ArrowRight" : "ArrowLeft";
                      if (e.key !== toward && e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      openFly(true);
                    }}
                  >
                    <span>{labels.moreModels}</span>
                    {remainingMore.length > 0 && (
                      <span className="ui-mdpc__more-count">{remainingMore.length}</span>
                    )}
                    <ChevronIcon />
                  </button>
                </div>
              )}
              {(rail || fillList) && <div ref={springRef} className="ui-mdpc__spring" aria-hidden="true" />}

              {toggles || selects || effortSlot || efforts || effortUnavailable || extraSettings ? (
                hasCustomSettings ? (
                  // Kettu: the agent's effort, segmented settings and switches in the same rows, and actions after them
                  <div ref={settingsRef} className="ui-mdpc__settings">
                    {effortSlot ? (
                      <div
                        className="ui-mdpc__effort-slot"
                        onPointerEnter={(e) =>
                          e.pointerType === "mouse" &&
                          setHint(effortUnavailable && !ownEffort ? "effortUnavailable" : "effort")
                        }
                        onPointerLeave={() => setHint(null)}
                      >
                        {effortSlot}
                      </div>
                    ) : ownEffort ? (
                      <div
                        className="ui-mdpc__effort ui-mdpc__effort--own"
                        onPointerEnter={(e) => e.pointerType === "mouse" && setHint("effort")}
                        onPointerLeave={() => setHint(null)}
                      >
                        <span className="ui-mdpc__effort-label" id={`${uid}-effort`}>
                          {effortLabel}
                        </span>
                        <div
                          ref={segRef}
                          className="ui-mdpc__segmented"
                          role="radiogroup"
                          aria-labelledby={`${uid}-effort`}
                          style={
                            thumb
                              ? {
                                  ["--x" as string]: `${thumb.x}px`,
                                  ["--y" as string]: `${thumb.y}px`,
                                  ["--w" as string]: `${thumb.w}px`,
                                  ["--h" as string]: `${thumb.h}px`,
                                }
                              : undefined
                          }
                          onKeyDown={onEffortKey}
                        >
                          <span ref={thumbRef} className="ui-mdpc__thumb" aria-hidden="true" />
                          {levels.map((x) => (
                            <button
                              key={x.id}
                              type="button"
                              role="radio"
                              aria-checked={x.id === effortNow}
                              tabIndex={x.id === effortNow ? 0 : -1}
                              data-effort={x.id}
                              className="ui-mdpc__seg-btn"
                              onClick={() => chooseEffort(x.id)}
                            >
                              {x.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      effortUnavailable && (
                        <div
                          className="ui-mdpc__effort ui-mdpc__effort--own"
                          onPointerEnter={(e) => e.pointerType === "mouse" && setHint("effortUnavailable")}
                          onPointerLeave={() => setHint(null)}
                        >
                          <span className="ui-mdpc__select-head">
                            <span className="ui-mdpc__effort-label">{effortLabel}</span>
                            <span
                              className="ui-mdpc__select-hint"
                              title={effortUnavailableHint ?? effortUnavailable}
                            >
                              {effortUnavailable}
                            </span>
                          </span>
                        </div>
                      )
                    )}
                    {typeof extraSettings === "function" ? extraSettings(flySide) : extraSettings}
                    {selects?.map((s) => (
                      <PickerSelectRow
                        key={s.id}
                        select={s}
                        uid={uid}
                        isOpen={isOpen}
                        cardKey={cardKey}
                        onHint={setHint}
                      />
                    ))}
                    {toggleButtons.length >= 2 ? (
                      <div className="ui-mdpc__toggle-row">{toggleButtons}</div>
                    ) : (
                      toggleButtons
                    )}
                    {actions?.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        aria-disabled={a.disabled || undefined}
                        className="ui-mdpc__toggle ui-mdpc__action"
                        onClick={() => {
                          if (a.disabled) return;
                          setOpen(false);
                          a.onSelect();
                        }}
                        onPointerEnter={(e) => e.pointerType === "mouse" && setHint(`action:${a.id}`)}
                        onPointerLeave={() => setHint(null)}
                        onFocus={() => setHint(`action:${a.id}`)}
                        onBlur={() => setHint(null)}
                      >
                        <span className="ui-mdpc__toggle-icon">{a.icon}</span>
                        <span className="ui-mdpc__toggle-label">{a.label}</span>
                        <ChevronIcon />
                      </button>
                    ))}
                  </div>
                ) : null
              ) : (
                <div ref={settingsRef} className="ui-mdpc__settings">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isThinking}
                    className="ui-mdpc__toggle"
                    onClick={toggleThinking}
                  >
                    <span className="ui-mdpc__toggle-icon">
                      <ThinkIcon />
                    </span>
                    <span className="ui-mdpc__toggle-label">Extended thinking</span>
                    <span className="ui-mdpc__switch" aria-hidden="true" />
                  </button>

                  {/* Effort unfolds under thinking, in place */}
                  <div className="ui-mdpc__fold" data-open={isThinking ? "" : undefined} inert={!isThinking}>
                    <div className="ui-mdpc__clip">
                      <div className="ui-mdpc__effort">
                        <span className="ui-mdpc__effort-label" id={`${uid}-effort`}>
                          Effort
                        </span>
                        <div
                          ref={segRef}
                          className="ui-mdpc__segmented"
                          role="radiogroup"
                          aria-labelledby={`${uid}-effort`}
                          style={
                            thumb
                              ? {
                                  ["--x" as string]: `${thumb.x}px`,
                                  ["--y" as string]: `${thumb.y}px`,
                                  ["--w" as string]: `${thumb.w}px`,
                                  ["--h" as string]: `${thumb.h}px`,
                                }
                              : undefined
                          }
                          onKeyDown={onEffortKey}
                        >
                          <span ref={thumbRef} className="ui-mdpc__thumb" aria-hidden="true" />
                          {EFFORTS.map((x) => (
                            <button
                              key={x.id}
                              type="button"
                              role="radio"
                              aria-checked={x.id === effortNow}
                              tabIndex={x.id === effortNow ? 0 : -1}
                              data-effort={x.id}
                              className="ui-mdpc__seg-btn"
                              onClick={() => chooseEffort(x.id)}
                            >
                              {x.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={isSearching}
                    className="ui-mdpc__toggle"
                    onClick={toggleSearch}
                    onPointerEnter={(e) => e.pointerType === "mouse" && setHint("search")}
                    onPointerLeave={() => setHint(null)}
                    onFocus={() => setHint("search")}
                    onBlur={() => setHint(null)}
                  >
                    <span className="ui-mdpc__toggle-icon">
                      <GlobeIcon />
                    </span>
                    <span className="ui-mdpc__toggle-label">Web search</span>
                    <span className="ui-mdpc__switch" aria-hidden="true" />
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* The last row: what the model you point at costs you */}
        <div className="ui-mdpc__foot">
          <span
            className="ui-mdpc__caption"
            aria-hidden="true"
            title={typeof caption === "string" ? caption : undefined}
          >
            <Swap id={captionKey} allowOutgoing={false}>{caption}</Swap>
          </span>
          {footerAction ?? (
            <span className="ui-mdpc__keys" aria-hidden="true">
              <kbd>↑↓</kbd>
              <kbd>↵</kbd>
            </span>
          )}
          <span className="ui-mdpc__sr" aria-live="polite">
            {isOpen ? spoken : ""}
          </span>
        </div>

        {flyOpen && (
          <div
            ref={flyRef}
            className="ui-mdpc__fly"
            data-overlay-layer=""
            data-side={flySide}
            data-rated={flyFit?.rated ? "" : undefined}
            style={
              {
                top: flyTop,
                width: flyFit?.width,
                translate: flyNudge ? `${flyNudge}px 0` : undefined,
                ...(flyRoom !== null ? { "--ui-mdpc-fly-room": `${flyRoom}px` } : {}),
              } as CSSProperties
            }
            role="dialog"
            aria-label={labels.moreModels}
            onPointerEnter={() => window.clearTimeout(flyTimer.current)}
            onPointerLeave={closeFlySoon}
          >
            <input
              ref={searchRef}
              className="ui-mdpc__search"
              placeholder={labels.searchModels}
              role="combobox"
              aria-label={labels.searchModels}
              aria-expanded="true"
              aria-controls={`${uid}-more`}
              aria-activedescendant={shownMore[safeFlyActive] ? `${uid}-more-${safeFlyActive}` : undefined}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setFlyPointing(true);
              }}
              onKeyDown={onFlyKey}
            />
            {flyFit?.rated && (
              <div className="ui-mdpc__fly-cols" aria-hidden="true">
                <StrengthColumns labels={labels} />
              </div>
            )}
            <div
              ref={flyListRef}
              id={`${uid}-more`}
              className="ui-mdpc__fly-list"
              role="listbox"
              aria-label={labels.moreModels}
              data-pointing={flyPointing ? "" : undefined}
              onPointerLeave={() => setFlyPointing(false)}
            >
              <span ref={flyFillRef} className="ui-mdpc__fill" aria-hidden="true" />
              {shownMore.length === 0 &&
                (q && moreEmpty ? moreEmpty(query.trim()) : <div className="ui-mdpc__empty">{labels.noMatch}</div>)}
              {shownMore.map((m, i) => {
                const rowDetail = m.flyCaption ?? m.caption ?? m.description;
                const rowInfo = rowDetail && rowDetail !== m.name ? rowDetail : m.flyDetail;
                const rowTitle = rowInfo ? `${m.name} · ${rowInfo}` : m.name;
                const rowAriaLabel = `${rowInfo ? `${m.name}, ${rowInfo}` : m.name}${strengthsText(m, labels)}`;
                return (
                  <Fragment key={m.id}>
                    {m.group && m.group !== shownMore[i - 1]?.group && (
                      <div
                        className="ui-mdpc__fly-group kmp-fly-group"
                        role="presentation"
                        title={m.group}
                      >
                        <span>{m.group}</span>
                      </div>
                    )}
                    <div
                      id={`${uid}-more-${i}`}
                      role="option"
                      aria-selected={m.id === chosen?.id}
                      aria-disabled={m.disabled || undefined}
                      aria-label={rowAriaLabel}
                      title={rowTitle}
                      className="ui-mdpc__fly-row kmp-fly-row"
                      data-fly-index={i}
                      data-disabled={m.disabled ? "true" : undefined}
                      data-fixable={m.disabled && m.action ? "" : undefined}
                      data-active={flyPointing && i === safeFlyActive ? "" : undefined}
                      onPointerEnter={() => {
                        flyLive.highlight(i);
                        setFlyPointing(true);
                      }}
                      onClick={() => pickModel(m)}
                      onDoubleClick={onDoublePick ? () => pickModel(m, true) : undefined}
                    >
                      <span className="ui-mdpc__fly-main">
                        <Glyph model={m} />
                        <span className="ui-mdpc__title-name" dir="auto">
                          {m.name}
                        </span>
                        {m.mark && <span className="kmp-new">{m.mark}</span>}
                        {m.flyDetail && (
                          <span className="ui-mdpc__fly-detail" data-tone={m.tone} dir="auto">
                            {m.flyDetail}
                          </span>
                        )}
                        {m.id === chosen?.id && <CheckIcon />}
                      </span>
                      {isRated(m) && <StrengthBars model={m} />}
                    </div>
                  </Fragment>
                );
              })}
            </div>
            {moreNote && <div className="ui-mdpc__fly-note">{moreNote}</div>}
          </div>
        )}
        {typeof sidePanel === "function" ? sidePanel(flySide) : sidePanel}
      </div>
    </div>
  );
}

const css = /* css */ `
/* Colors and motion as variables – override them on .ui-mdpc */
.ui-mdpc {
  --ui-mdpc-card: #ffffff;
  --ui-mdpc-strong: var(--aui-ink, #000000);
  --ui-mdpc-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-mdpc-text: var(--aui-muted, rgba(0, 0, 0, 0.61));
  --ui-mdpc-muted: var(--aui-muted, rgba(0, 0, 0, 0.45));
  --ui-mdpc-faint: var(--aui-placeholder, rgba(0, 0, 0, 0.27));
  --ui-mdpc-icon: var(--aui-muted, rgba(0, 0, 0, 0.447));
  --ui-mdpc-line: var(--aui-border, rgba(0, 0, 0, 0.06));
  --ui-mdpc-line-strong: rgba(0, 0, 0, 0.1);
  --ui-mdpc-fill: rgba(0, 0, 0, 0.06);
  --ui-mdpc-wash: var(--aui-subtle, rgba(0, 0, 0, 0.03));
  --ui-mdpc-bar: rgba(0, 0, 0, 0.2);
  --ui-mdpc-bar-off: rgba(0, 0, 0, 0.06);
  --ui-mdpc-switch: rgba(0, 0, 0, 0.1);
  --ui-mdpc-knob: #ffffff;
  --ui-mdpc-accent: rgba(0, 96, 226, 0.765);
  --ui-mdpc-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  /* Strokes are shadows: a 0.5px hairline plus a soft lift */
  --ui-mdpc-shadow-tile: 0 0 0 0.5px rgba(0, 0, 0, 0.1), 0 1px 1px -1px rgba(0, 0, 0, 0.1);
  --ui-mdpc-shadow-pop: var(--aui-shadow-popover, 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 12px 28px -10px rgba(0, 0, 0, 0.16), 0 1px 2px 0 rgba(0, 0, 0, 0.05));
  --ui-mdpc-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  --ui-mdpc-glide: cubic-bezier(0.25, 1, 0.3, 1);
  position: relative;
  display: inline-block;
  max-width: 100%;
  min-width: 0;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: calc(13px * var(--ui-scale));
  line-height: calc(20px * var(--ui-scale));
  font-weight: 400;
  color: var(--ui-mdpc-ink);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-mdpc *, .ui-mdpc *::before, .ui-mdpc *::after { box-sizing: border-box; }
:where(.ui-mdpc) button { appearance: none; margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-mdpc button:focus-visible { outline: 2px solid var(--ui-mdpc-focus); outline-offset: 2px; }
/* Kettu: the menu's columns clip and its rows touch hairlines, so the ring is drawn inside the button */
.ui-mdpc .ui-mdpc__pop button:focus-visible { outline-offset: -2px; }
.ui-mdpc svg { display: block; flex: none; }
.ui-mdpc b { font-weight: 500; color: var(--ui-mdpc-ink); }
.ui-mdpc__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* ----- Trigger: a quiet button – glyph, name and a small chevron ----- */
.ui-mdpc__trigger { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; height: calc(28px * var(--ui-scale)); padding: 0 6px 0 6px; border-radius: calc(var(--aui-radius, 7px) - 1px); font-weight: 500; color: var(--ui-mdpc-text); white-space: nowrap; transition: background-color 160ms ease, color 160ms ease; }
.ui-mdpc__trigger:hover, .ui-mdpc[data-open] .ui-mdpc__trigger { background: var(--ui-mdpc-wash); color: var(--ui-mdpc-ink); }
.ui-mdpc__trigger .ui-mdpc__glyph { width: calc(18px * var(--ui-scale)); height: calc(18px * var(--ui-scale)); border-radius: 5px; font-size: calc(10px * var(--ui-scale)); }
.ui-mdpc__trigger .ui-mdpc__glyph > svg { width: 10px; height: 10px; }
.ui-mdpc__name { display: grid; min-width: 0; }
.ui-mdpc__chevron { margin-left: -2px; color: var(--ui-mdpc-icon); transition: transform 300ms var(--ui-mdpc-ease); }
.ui-mdpc[data-open] .ui-mdpc__chevron { transform: rotate(180deg); }
.ui-mdpc__flag { display: grid; grid-template-columns: 0fr; margin-left: -6px; opacity: 0; color: var(--ui-mdpc-accent); transition: grid-template-columns 360ms var(--ui-mdpc-ease), margin 360ms var(--ui-mdpc-ease), opacity 220ms ease; }
.ui-mdpc__flag > span { min-width: 0; overflow: hidden; }
.ui-mdpc__flag[data-on] { grid-template-columns: 1fr; margin-left: -2px; opacity: 1; transition: grid-template-columns 360ms var(--ui-mdpc-ease), margin 360ms var(--ui-mdpc-ease), opacity 280ms ease 80ms; }

/* Glyph: a small white tile with a hairline */
.ui-mdpc__glyph { display: grid; flex: none; place-items: center; width: calc(20px * var(--ui-scale)); height: calc(20px * var(--ui-scale)); overflow: hidden; border-radius: 5px; background: var(--ui-mdpc-card); box-shadow: var(--ui-mdpc-shadow-tile); font-size: calc(10px * var(--ui-scale)); font-weight: 500; line-height: 1; color: var(--ui-mdpc-strong); }
.ui-mdpc__glyph > svg, .ui-mdpc__glyph > img { width: 12px; height: 12px; }

/* ----- Menu: one white popover, unfolds softly from the trigger ----- */
.ui-mdpc__pop {
  position: absolute;
  z-index: 30;
  top: calc(100% + 6px);
  left: 0;
  width: min(320px * var(--ui-scale), calc(100vw - 32px));
  container-type: inline-size;
  border-radius: var(--aui-radius-lg, 10px);
  background: var(--aui-overlay, var(--ui-mdpc-card));
  box-shadow: var(--ui-mdpc-shadow-pop);
  transform-origin: top left;
  opacity: 0;
  visibility: hidden;
  transform: translateY(-4px) scale(0.96);
  transition: opacity 160ms ease, transform 220ms var(--ui-mdpc-ease), visibility 0s linear 220ms;
}
.ui-mdpc[data-align="end"] .ui-mdpc__pop { left: auto; right: 0; transform-origin: top right; }
.ui-mdpc[data-side="top"] .ui-mdpc__pop { top: auto; bottom: calc(100% + 6px); transform-origin: bottom left; transform: translateY(4px) scale(0.96); }
.ui-mdpc[data-side="top"][data-align="end"] .ui-mdpc__pop { transform-origin: bottom right; }
.ui-mdpc[data-open] .ui-mdpc__pop { opacity: 1; visibility: visible; transform: none; transition: opacity 200ms ease, transform 320ms var(--ui-mdpc-ease), visibility 0s; }
:where(.ui-mdpc__pop[popover]) { inset: auto; margin: 0; padding: 0; border: 0; overflow: visible; color: inherit; max-width: none; }
.ui-mdpc__pop[popover]:popover-open { position: fixed; }

.ui-mdpc__card { padding: 4px; }
.ui-mdpc__head { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: calc(28px * var(--ui-scale)); padding: 4px 8px 0; font-size: calc(10px * var(--ui-scale)); font-weight: 500; line-height: calc(16px * var(--ui-scale)); letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-mdpc-muted); }
.ui-mdpc__cols { display: grid; grid-template-columns: repeat(3, calc(40px * var(--ui-scale))); gap: 8px; }
.ui-mdpc__cols > span { display: flex; justify-content: center; white-space: nowrap; }

/* ----- Rows ----- */
.ui-mdpc__list { display: grid; gap: 0; border-radius: calc(var(--aui-radius-sm, 5px) + 1px); outline: none; position: relative; max-height: min(360px * var(--ui-scale), 50vh); overflow-y: auto; overscroll-behavior: contain; }
/* No models: one quiet line instead of an empty menu */
.ui-mdpc__empty { padding: 14px 8px; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-muted); text-align: center; }
.ui-mdpc__option { display: flex; align-items: center; gap: 10px; min-height: calc(44px * var(--ui-scale)); padding: 6px 8px; border-radius: calc(var(--aui-radius-sm, 5px) + 1px); cursor: pointer; transition: background-color 90ms ease-out, opacity 200ms ease; }
/* The fill appears crisply on the row under the pointer and fades out when the pointer leaves the list */
.ui-mdpc__list[data-pointing] .ui-mdpc__option[data-active] { background: var(--ui-mdpc-fill); }
.ui-mdpc__list:focus-visible { outline: none; }
.ui-mdpc__list:focus-visible .ui-mdpc__option[data-active] { background: var(--ui-mdpc-fill); outline: 2px solid var(--ui-mdpc-focus); outline-offset: -2px; }
.ui-mdpc__list[data-pointing] .ui-mdpc__option:not([data-active]) { opacity: 0.55; }
.ui-mdpc__text { display: grid; flex: 1; min-width: 0; }
.ui-mdpc__title { display: flex; align-items: center; gap: 4px; min-width: 0; font-weight: 500; color: var(--ui-mdpc-strong); }
.ui-mdpc__title-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-mdpc__check { color: var(--ui-mdpc-accent); animation: ui-mdpc-pop 320ms var(--ui-mdpc-ease) both; }
.ui-mdpc__desc { overflow: hidden; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-text); white-space: nowrap; text-overflow: ellipsis; }

/* Strength bars: five small segments each. The lit row fills them one after another, in the accent */
.ui-mdpc__bars { display: grid; flex: none; grid-template-columns: repeat(3, calc(40px * var(--ui-scale))); gap: 8px; }
.ui-mdpc__meter { display: grid; grid-template-columns: repeat(5, 1fr); gap: 2px; height: 4px; }
.ui-mdpc__seg { border-radius: 1px; background: var(--ui-mdpc-bar-off); transition: background-color 180ms ease, transform 260ms var(--ui-mdpc-ease); }
.ui-mdpc__seg[data-on] { background: var(--ui-mdpc-bar); }
.ui-mdpc__option[data-lit] .ui-mdpc__seg[data-on], .ui-mdpc__fly-row[data-active] .ui-mdpc__seg[data-on] { background: var(--ui-mdpc-accent); transition-delay: calc(var(--c) * 70ms + var(--s) * 45ms); animation: ui-mdpc-fill 360ms var(--ui-mdpc-ease) both; animation-delay: calc(var(--c) * 70ms + var(--s) * 45ms); }
.ui-mdpc__varies { flex: none; width: calc(136px * var(--ui-scale)); font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-muted); text-align: center; }

/* ----- Switches and effort ----- */
.ui-mdpc__settings { margin: 4px -4px 0; padding: 4px 4px 0; border-top: 0.5px solid var(--ui-mdpc-line); }
.ui-mdpc__toggle { display: flex; align-items: center; gap: 10px; width: 100%; height: calc(32px * var(--ui-scale)); padding: 0 8px; border-radius: calc(var(--aui-radius-sm, 5px) + 1px); color: var(--ui-mdpc-ink); transition: background-color 90ms ease-out; }
.ui-mdpc__toggle:hover { background: var(--ui-mdpc-fill); }
.ui-mdpc__toggle-icon { display: grid; flex: none; place-items: center; width: 20px; color: var(--ui-mdpc-icon); transition: color 200ms ease; }
.ui-mdpc__toggle[aria-checked="true"] .ui-mdpc__toggle-icon { color: var(--ui-mdpc-ink); }
.ui-mdpc__toggle-label { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
/* Switch: a soft square track – no full pill – that turns blue when on */
.ui-mdpc__switch { position: relative; flex: none; width: 26px; height: 16px; border-radius: 5px; background: var(--ui-mdpc-switch); transition: background-color 220ms ease; }
.ui-mdpc__switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 3.5px; background: var(--ui-mdpc-knob); box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.06), 0 1px 2px rgba(0, 0, 0, 0.16); transition: transform 280ms var(--ui-mdpc-ease); }
.ui-mdpc__toggle[aria-checked="true"] .ui-mdpc__switch { background: var(--ui-mdpc-accent); }
.ui-mdpc__toggle[aria-checked="true"] .ui-mdpc__switch::after { transform: translateX(10px); }

.ui-mdpc__fold { display: grid; grid-template-rows: 0fr; opacity: 0; transition: grid-template-rows 420ms var(--ui-mdpc-ease), opacity 220ms ease; }
.ui-mdpc__fold[data-open] { grid-template-rows: 1fr; opacity: 1; transition: grid-template-rows 420ms var(--ui-mdpc-ease), opacity 320ms ease 100ms; }
.ui-mdpc__clip { min-height: 0; overflow: hidden; }
/* Effort: the label lines up with the switch labels, the levels are tab buttons with a fill that slides */
.ui-mdpc__effort { display: flex; align-items: center; gap: 10px; padding: 2px 8px 6px 38px; }
.ui-mdpc__effort-label { flex: 1; min-width: 0; color: var(--ui-mdpc-text); }
/* Each level is as wide as its word; the fill is measured and glides from one to the next */
.ui-mdpc__segmented { position: relative; display: flex; flex: none; gap: 4px; }
.ui-mdpc__thumb { position: absolute; top: 0; left: 0; width: var(--w, 0); height: var(--h, 100%); border-radius: var(--aui-radius-sm, 5px); background: var(--ui-mdpc-fill); transform: translate(var(--x, 0), var(--y, 0)); transition: transform 220ms var(--ui-mdpc-ease), width 220ms var(--ui-mdpc-ease), height 220ms var(--ui-mdpc-ease); }
.ui-mdpc__seg-btn { position: relative; height: calc(22px * var(--ui-scale)); padding: 0 7px; border-radius: var(--aui-radius-sm, 5px); box-shadow: inset 0 0 0 0.5px var(--ui-mdpc-line); font-size: calc(12px * var(--ui-scale)); font-weight: 500; line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-text); text-align: center !important; transition: color 160ms ease, background-color 160ms ease; }
.ui-mdpc__seg-btn[aria-checked="true"] { color: var(--ui-mdpc-ink); }
.ui-mdpc__seg-btn[aria-checked="false"]:hover { background: var(--ui-mdpc-wash); color: var(--ui-mdpc-ink); }

/* ----- Last row: what the model you point at costs you ----- */
${MODEL_PICKER_SWAP_CSS}
@keyframes ui-mdpc-pop { from { opacity: 0; transform: scale(0.6); } }
@keyframes ui-mdpc-fill { 0% { transform: scaleY(1); } 45% { transform: scaleY(1.6); } 100% { transform: scaleY(1); } }

/* Narrow menus: the glyphs in the rows and the key hints give way, effort moves left */
@container (max-width: 300px) {
  .ui-mdpc__option .ui-mdpc__glyph { display: none; }
  .ui-mdpc__keys { display: none; }
  .ui-mdpc__effort { padding-left: 8px; }
}

@media (pointer: coarse) {
  .ui-mdpc__trigger { height: calc(34px * var(--ui-scale)); }
  .ui-mdpc__option { min-height: calc(52px * var(--ui-scale)); }
  .ui-mdpc__toggle { height: calc(40px * var(--ui-scale)); }
  .ui-mdpc__seg-btn { height: calc(30px * var(--ui-scale)); padding: 0 10px; }
  .ui-mdpc__keys { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-mdpc *, .ui-mdpc *::before, .ui-mdpc *::after { animation: none !important; transition: none !important; }
  .ui-mdpc__fill { transition: opacity 120ms ease-out !important; }
}
:root[data-reduce-motion="always"] .ui-mdpc *,
:root[data-reduce-motion="always"] .ui-mdpc *::before,
:root[data-reduce-motion="always"] .ui-mdpc *::after { animation: none !important; transition: none !important; }
:root[data-reduce-motion="always"] .ui-mdpc__fill { transition: opacity 120ms ease-out !important; }
${MODEL_PICKER_SWAP_REDUCED_MOTION_CSS}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-mdpc {
  --ui-mdpc-card: #1c1c1e;
  --ui-mdpc-strong: var(--aui-ink, #ffffff);
  --ui-mdpc-ink: var(--aui-ink, rgba(255, 255, 255, 0.9));
  --ui-mdpc-text: var(--aui-muted, rgba(255, 255, 255, 0.62));
  --ui-mdpc-muted: var(--aui-muted, rgba(255, 255, 255, 0.46));
  --ui-mdpc-faint: var(--aui-placeholder, rgba(255, 255, 255, 0.3));
  --ui-mdpc-icon: var(--aui-muted, rgba(255, 255, 255, 0.5));
  --ui-mdpc-line: var(--aui-border, rgba(255, 255, 255, 0.08));
  --ui-mdpc-line-strong: rgba(255, 255, 255, 0.12);
  --ui-mdpc-fill: rgba(255, 255, 255, 0.08);
  --ui-mdpc-wash: var(--aui-subtle, rgba(255, 255, 255, 0.04));
  --ui-mdpc-bar: rgba(255, 255, 255, 0.24);
  --ui-mdpc-bar-off: rgba(255, 255, 255, 0.08);
  --ui-mdpc-switch: rgba(255, 255, 255, 0.14);
  --ui-mdpc-knob: #ffffff;
  --ui-mdpc-accent: var(--aui-blue, #4fb0fe);
  --ui-mdpc-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-mdpc-shadow-tile: 0 0 0 0.5px rgba(255, 255, 255, 0.12), 0 1px 2px rgba(0, 0, 0, 0.4);
  --ui-mdpc-shadow-pop: var(--aui-shadow-popover, 0 0 0 0.5px rgba(255, 255, 255, 0.12), 0 12px 28px -10px rgba(0, 0, 0, 0.6), 0 1px 2px 0 rgba(0, 0, 0, 0.4));
}
:where(.dark, [data-theme="dark"]) .ui-mdpc__glyph { background: #2a2a2d; }

/* ----- Kettu ----- */
/* The model list scrolls independently so the header stays fixed at top and effort/settings stay pinned at bottom */
.ui-mdpc__pop { display: flex; flex-direction: column; max-height: var(--ui-mdpc-room, none); }
.ui-mdpc__card { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; }
.ui-mdpc__pop[data-tight] .ui-mdpc__card { overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; }
.ui-mdpc__card > *, .ui-mdpc__foot { flex: none; }
.ui-mdpc__card > .ui-mdpc__spring { flex: 1 1 auto; min-height: 0; }
.ui-mdpc__card > .ui-mdpc__list { flex: 0 1 auto; min-height: 0; max-height: min(360px * var(--ui-scale), 50vh); overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; align-content: start; }
.ui-mdpc__pop[data-rail] > .ui-mdpc__card > .ui-mdpc__list { max-height: none; }
/* Gliding highlight behind the hovered/active row in both the main list and More models */
.ui-mdpc__fly-list { position: relative; }
.ui-mdpc__fill { position: absolute; left: 0; right: 0; top: 0; height: 0; border-radius: calc(var(--aui-radius-sm, 5px) + 1px); background: var(--ui-mdpc-fill); opacity: 0; pointer-events: none; transition: transform 190ms var(--ui-mdpc-glide), height 190ms var(--ui-mdpc-glide), opacity 160ms ease-out; }
.ui-mdpc__fill[data-glide="false"] { transition: opacity 160ms ease-out; }
.ui-mdpc__option, .ui-mdpc__fly-row { position: relative; z-index: 1; }
.ui-mdpc__list[data-pointing] .ui-mdpc__option[data-active],
.ui-mdpc__fly-list[data-pointing] .ui-mdpc__fly-row[data-active] { background: transparent; }
/* Subtle inline tag and hairline separator for a temporary unpinned active row */
.ui-mdpc__tag { flex: none; height: calc(16px * var(--ui-scale)); padding: 0 5px; border-radius: calc(var(--aui-radius-sm, 5px) - 1px); font-size: calc(10.5px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); font-weight: 500; color: var(--ui-mdpc-muted); box-shadow: inset 0 0 0 0.5px var(--ui-mdpc-line-strong); white-space: nowrap; }
.ui-mdpc__sep { height: 0; margin: 4px 8px; border-top: 0.5px solid var(--ui-mdpc-line); }
/* Side-by-side switches when an agent has two or more toggles */
.ui-mdpc__toggle-row { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.ui-mdpc__toggle-row .ui-mdpc__toggle { min-width: 0; gap: 8px; }
/* Trigger width morph */
.ui-mdpc__trigger[data-morph] { transition: width 260ms var(--ui-mdpc-glide), background-color 160ms ease, color 160ms ease; overflow: hidden; }
/* Card directional entrance when switching agents on the rail */
.ui-mdpc__card[data-enter] { animation: ui-mdpc-card-in 240ms var(--ui-mdpc-glide) both; }
.ui-mdpc__card[data-enter="up"] { --ui-mdpc-from: -6px; }
.ui-mdpc__card[data-enter="down"] { --ui-mdpc-from: 6px; }
@keyframes ui-mdpc-card-in { from { opacity: 0; transform: translateY(var(--ui-mdpc-from, 6px)); filter: blur(2px); } to { opacity: 1; transform: none; filter: none; } }
/* A switch's effect sits behind the menu's rows, clipped to its corners */
.ui-mdpc__glow { position: absolute; inset: 0; z-index: 0; overflow: hidden; border-radius: inherit; pointer-events: none; animation: ui-mdpc-glow-in 420ms ease both; transition: opacity 400ms ease; }
.ui-mdpc__glow[data-leaving] { opacity: 0; animation: none; }
.ui-mdpc__card, .ui-mdpc__foot { position: relative; z-index: 1; }
@keyframes ui-mdpc-glow-in { from { opacity: 0; } to { opacity: 1; } }
/* A switch's name or speed badge unfolds on the trigger while it is on */
.ui-mdpc__unfold { display: grid; grid-template-columns: 0fr; margin-left: -6px; opacity: 0; transition: grid-template-columns 360ms var(--ui-mdpc-ease), margin 360ms var(--ui-mdpc-ease), opacity 220ms ease; }
.ui-mdpc__unfold > .ui-mdpc__detail, .ui-mdpc__unfold > .ui-mdpc__unfold-inner { min-width: 0; overflow: hidden; margin-left: 0; white-space: nowrap; }
.ui-mdpc__unfold > .ui-mdpc__unfold-inner { display: inline-flex; align-items: center; }
.ui-mdpc__unfold[data-on] { grid-template-columns: 1fr; margin-left: -2px; opacity: 1; transition: grid-template-columns 360ms var(--ui-mdpc-ease), margin 360ms var(--ui-mdpc-ease), opacity 280ms ease 80ms; }
.ui-mdpc__list[data-unrated] .ui-mdpc__varies { display: none; }
/* The level on the trigger */
.ui-mdpc__detail { flex: none; margin-left: -2px; color: var(--ui-mdpc-muted); font-weight: 400; }
/* The agent's own levels: the label on top, the levels wrapping across the menu */
.ui-mdpc__effort--own { flex-wrap: wrap; gap: 6px 10px; padding: 6px 8px 8px; }
.ui-mdpc__effort--own .ui-mdpc__effort-label { flex-basis: 100%; }
.ui-mdpc__effort--own .ui-mdpc__select-head { display: flex; flex-basis: 100%; align-items: baseline; justify-content: space-between; gap: 10px; min-width: 0; }
.ui-mdpc__effort--own .ui-mdpc__select-head .ui-mdpc__effort-label { flex: 0 0 auto; }
.ui-mdpc__select-hint { min-width: 0; overflow: hidden; font-size: calc(11.5px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-muted); white-space: nowrap; text-overflow: ellipsis; text-align: right; }
.ui-mdpc__select-row[data-disabled] { opacity: 0.45; }
.ui-mdpc__select-row[data-disabled] .ui-mdpc__seg-btn { cursor: default; }
.ui-mdpc__effort--own .ui-mdpc__segmented { flex: 1 1 100%; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.ui-mdpc__effort--own .ui-mdpc__seg-btn { flex: 1 0 auto; max-width: 100%; padding: 0 6px; overflow: hidden; text-overflow: ellipsis; }
.ui-mdpc__toggle:disabled, .ui-mdpc__action[aria-disabled] { opacity: 0.45; cursor: default; }
.ui-mdpc__toggle:disabled:hover, .ui-mdpc__action[aria-disabled]:hover { background: none; }
.ui-mdpc__action .ui-mdpc__chevron, .ui-mdpc[data-open] .ui-mdpc__action .ui-mdpc__chevron { flex: none; transform: rotate(-90deg); }
/* More models: one quiet row under the list */
.ui-mdpc__more { padding: 2px 0 0; }
.ui-mdpc__more-btn { display: flex; align-items: center; gap: 8px; width: 100%; height: calc(32px * var(--ui-scale)); padding: 0 8px; border-radius: 6px; color: var(--ui-mdpc-text); }
.ui-mdpc__more-btn:hover { background: var(--ui-mdpc-fill); color: var(--ui-mdpc-ink); }
.ui-mdpc__more-btn > span:first-child { flex: 1; text-align: left; }
.ui-mdpc__more-btn .ui-mdpc__chevron, .ui-mdpc[data-open] .ui-mdpc__more-btn .ui-mdpc__chevron { transform: rotate(-90deg); }
.ui-mdpc__more-count { font-size: calc(12px * var(--ui-scale)); color: var(--ui-mdpc-muted); font-variant-numeric: tabular-nums; }
.ui-mdpc__more-btn[data-open] { background: var(--ui-mdpc-fill); color: var(--ui-mdpc-ink); }
.ui-mdpc__more-btn[data-side="left"] .ui-mdpc__chevron, .ui-mdpc[data-open] .ui-mdpc__more-btn[data-side="left"] .ui-mdpc__chevron { transform: rotate(90deg); }
/* More models: a second card beside the menu */
.ui-mdpc__fly { position: absolute; z-index: 1; left: calc(100% + 6px); min-width: calc(260px * var(--ui-scale)); padding: 4px; border-radius: 10px; background: var(--ui-mdpc-card); box-shadow: var(--ui-mdpc-shadow-pop); animation: ui-mdpc-fly-in 200ms var(--ui-mdpc-ease) both; }
.ui-mdpc__fly[data-side="left"] { left: auto; right: calc(100% + 6px); animation-name: ui-mdpc-fly-in-left; }
.ui-mdpc__fly-list { display: grid; max-height: min(240px * var(--ui-scale), var(--ui-mdpc-fly-room, 240px)); margin-top: 4px; overflow-y: auto; overscroll-behavior: contain; }
/* The bars of a row whose name needs their room wrap below it, out of sight */
.ui-mdpc__fly-row { display: flex; flex-wrap: wrap; align-items: center; column-gap: 10px; height: calc(32px * var(--ui-scale)); overflow: hidden; padding: 0 8px; border-radius: 6px; font-weight: 500; color: var(--ui-mdpc-strong); cursor: pointer; }
.ui-mdpc__fly-row[data-active] { background: var(--ui-mdpc-fill); }
.ui-mdpc__fly-main { display: flex; flex: 1 1 auto; align-items: center; gap: 10px; min-width: 0; height: 100%; }
.ui-mdpc__fly:not([data-rated]) .ui-mdpc__bars { display: none; }
/* One gutter for both, so the headings stay over the bars whether or not the list scrolls */
.ui-mdpc__fly-cols, .ui-mdpc__fly[data-rated] .ui-mdpc__fly-list { --scrollbar-gutter-size: var(--scrollbar-size-tight); scrollbar-gutter: stable; }
.ui-mdpc__fly-cols { display: flex; justify-content: flex-end; overflow: hidden; padding: 6px 8px 0; font-size: calc(11px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-muted); }
.ui-mdpc__fly-row .ui-mdpc__title-name { flex: 1; }
.ui-mdpc__fly-detail { flex: 0 1 auto; min-width: 0; max-width: 45%; overflow: hidden; font-size: calc(12px * var(--ui-scale)); font-weight: 400; line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-mdpc__fly-note { margin: 4px -4px -4px; padding: 6px 12px 8px; border-top: 0.5px solid var(--ui-mdpc-line); font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-mdpc-muted); }
@keyframes ui-mdpc-fly-in { from { opacity: 0; transform: translateX(-4px) scale(0.98); } }
@keyframes ui-mdpc-fly-in-left { from { opacity: 0; transform: translateX(4px) scale(0.98); } }
.ui-mdpc__search { width: 100%; height: calc(30px * var(--ui-scale)); margin: 0; padding: 0 8px; border: 0; border-radius: 6px; outline: 0; background: var(--ui-mdpc-wash); box-shadow: inset 0 0 0 0.5px var(--ui-mdpc-line-strong); font: inherit; font-size: calc(13px * var(--ui-scale)); color: var(--ui-mdpc-ink); }
.ui-mdpc__search::placeholder { color: var(--ui-mdpc-faint); }
/* A rail at the menu's left: the card and the last row share the column beside it */
.ui-mdpc__pop[data-rail] { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; }
.ui-mdpc__pop[data-rail] > :first-child { grid-row: 1 / span 2; grid-column: 1; }
.ui-mdpc__pop[data-rail] > .ui-mdpc__card { grid-row: 1; grid-column: 2; }
.ui-mdpc__pop[data-rail] > .ui-mdpc__foot { grid-row: 2; grid-column: 2; }
.ui-mdpc__pop[data-rail] .ui-mdpc__list { align-content: start; }
/* Rows held while the models are read */
.ui-mdpc__skel { min-height: calc(46px * var(--ui-scale)); pointer-events: none; }
.ui-mdpc__skel-line { display: block; height: 12px; border-radius: 6px; background: var(--ui-mdpc-fill); }
.ui-mdpc__skel-line--desc { height: 10px; margin-top: 6px; }
`;
