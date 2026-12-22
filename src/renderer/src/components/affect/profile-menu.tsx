// affectUI - licensed under https://www.affectui.com/license, not under this project's open-source license.
"use client";

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { profileMenuKeepsEnd, profileMenuRowEndSlot } from "@shared/profile-menu-end";
import { attachGlideFill, supportsFineHover } from "@renderer/lib/glide-fill";
import { activeElementInRoot } from "../../lib/affect-popover";

/*
 * Profile Menu (Clean) – an account card with the signed-in user, menu actions and profile setup progress, in a single self-contained file.
 * Clean style: no tray – one white menu card with hairline shadows; the setup progress is its last row under a hairline.
 * The styles are injected below, so no extra files are needed.
 */

export type ProfileMenuItem = {
  id: string;
  label: string;
  icon?: ReactNode;
  /** Small pill on the right, e.g. "New" */
  badge?: string;
  /** Plain gray words at the end, e.g. "Offline" */
  note?: string;
  /** "quiet" draws the row a step lighter; "away" grays its label and fades its icon */
  tone?: "quiet" | "away";
  onSelect?: () => void;
  /** A keyboard shortcut at the end, e.g. "⌘," */
  shortcut?: string;
  /** A check at the end, for the current choice */
  checked?: boolean;
  /** A hairline above this item, to group the ones after it */
  divider?: boolean;
  /** Your own words at the end in place of a note, e.g. how much of a limit is used */
  value?: ReactNode;
  /** What screen readers say for the row, when its label alone misses its value */
  ariaLabel?: string;
  /** Draws the row as a button across the card: "primary" for the one thing to do, "soft" for a calm one */
  button?: "primary" | "soft";
  /** A small gray line, not something to pick: a title over the items after it, or a note */
  heading?: boolean;
  /** Your own control in place of the row, e.g. a Segmented Control across the card */
  control?: ReactNode;
  /** More actions on a card that opens beside this row on hover, click or Arrow Right */
  submenu?: ProfileMenuItem[];
};

export type ProfileSetup = {
  /** Steps finished so far */
  done: number;
  total: number;
  /** The next open step, shown as a shortcut under the bar */
  next?: string;
  onContinue?: () => void;
};

export type ProfileMenuProps = {
  name: string;
  /** A small mark right after the name, e.g. the plan */
  tag?: ReactNode;
  email: string;
  /** Replaces the default avatar */
  avatar?: ReactNode;
  items?: ProfileMenuItem[];
  /** Profile setup progress under the actions – leave empty to hide */
  setup?: ProfileSetup;
  /** Your own last row under the hairline, in place of the setup progress */
  footer?: ReactNode;
  /** Words the menu says to screen readers, for translation */
  labels?: { menu?: string };
  /** Makes the header a button, e.g. to edit the profile, with an arrow that shows on hover */
  onUser?: () => void;
  /** The header button's name and tooltip */
  userLabel?: string;
  className?: string;
};

// Counts get separators; anything that isn't a finite number reads as 0
const count = new Intl.NumberFormat("en");
const finite = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/** Clamps a flyout submenu's top offset (relative to `.ui-pmc`) so it stays inside the viewport. */
export function clampSubmenuTop({
  preferredTop,
  rootTop,
  sideHeight,
  viewportHeight,
  margin = 8,
}: {
  preferredTop: number;
  rootTop: number;
  sideHeight: number;
  viewportHeight: number;
  margin?: number;
}): number {
  if (viewportHeight <= margin * 2 || sideHeight <= 0) return preferredTop;
  const minTop = margin - rootTop;
  const maxTop = Math.max(minTop, viewportHeight - margin - sideHeight - rootTop);
  return Math.min(Math.max(preferredTop, minTop), maxTop);
}

export function ProfileMenu({
  name,
  tag,
  email,
  avatar,
  items = defaultItems,
  setup,
  footer,
  labels,
  onUser,
  userLabel,
  className,
}: ProfileMenuProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLDivElement>(null);
  // The row whose submenu card is open, and where that card sits
  const [sub, setSub] = useState<{ id: string; top: number } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  // Gaps in the list are skipped, an image that fails to load falls back to the default avatar
  const list = (Array.isArray(items) ? items : []).filter((item): item is ProfileMenuItem => !!item && typeof item === "object");
  const [broken, setBroken] = useState(false);
  const shownName = typeof name === "string" ? name.trim() : "";
  // The progress bar fills up once the card is on screen
  const [filled, setFilled] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && (setFilled(true), io.disconnect()), {
      threshold: 0.3,
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Arrow keys move between the actions, like in a native menu; controls and titles are passed over
  const move = (box: HTMLElement | null, e: KeyboardEvent) => {
    const buttons = [...(box?.querySelectorAll<HTMLButtonElement>(":scope > .ui-pmc__item") ?? [])];
    const i = buttons.indexOf(activeElementInRoot(box) as HTMLButtonElement);
    const next =
      e.key === "ArrowDown" ? (i + 1) % buttons.length
      : e.key === "ArrowUp" ? (i - 1 + buttons.length) % buttons.length
      : e.key === "Home" ? 0
      : e.key === "End" ? buttons.length - 1
      : null;
    if (next === null) return false;
    e.preventDefault();
    buttons[next]?.focus();
    return true;
  };
  const openSub = (id: string, row: HTMLElement, focus = false) => {
    const root = rootRef.current;
    if (!root) return;
    // Level with its row: the card's first item sits where the row is
    setSub({ id, top: row.getBoundingClientRect().top - root.getBoundingClientRect().top - 4 });
    if (focus) requestAnimationFrame(() => sideRef.current?.querySelector<HTMLElement>(".ui-pmc__item")?.focus());
  };
  const onKey = (e: KeyboardEvent) => {
    if (move(listRef.current, e)) return;
    const row = activeElementInRoot(listRef.current) as HTMLElement | null;
    const id = row?.dataset.sub;
    if (id && (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      openSub(id, row, true);
    }
  };
  const onSideKey = (e: KeyboardEvent) => {
    if (move(sideRef.current, e)) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      const id = sub?.id;
      setSub(null);
      listRef.current?.querySelector<HTMLElement>(`[data-sub="${id}"]`)?.focus();
    }
  };
  const subItem = sub ? list.find((item) => item.id === sub.id && item.submenu?.length) : undefined;
  // Gliding hover fill on the main list: glides smoothly across actions and dividers, fades out
  // over embedded controls/headings, and rests on the trigger row while its submenu is open.
  useLayoutEffect(() => {
    const box = listRef.current;
    if (!box || !supportsFineHover()) return;
    return attachGlideFill(box, {
      resolve: (target) => {
        const row = target.closest(".ui-pmc__item");
        if (row && row.closest(".ui-pmc__items") === box) {
          return row.matches(":disabled") ? null : row;
        }
        if (target.closest(".ui-pmc__heading, .ui-pmc__control")) return null;
        return undefined;
      },
      rest: () => box.querySelector(':scope > .ui-pmc__item[aria-expanded="true"]'),
      // A row drawn as a button keeps its own fill
      ownsFill: (row) => row.hasAttribute("data-button"),
      followFocus: true,
    });
  }, []);
  // Independent gliding hover fill on the flyout submenu card when open.
  useLayoutEffect(() => {
    const side = sideRef.current;
    if (!subItem || !side || !supportsFineHover()) return;
    return attachGlideFill(side, {
      resolve: (target) => {
        const row = target.closest(".ui-pmc__item");
        if (row && row.closest(".ui-pmc__side") === side) {
          return row.matches(":disabled") ? null : row;
        }
        if (target.closest(".ui-pmc__heading, .ui-pmc__control")) return null;
        return undefined;
      },
      followFocus: true,
    });
  }, [subItem?.id]);
  // Keep the flyout submenu inside the viewport vertically when the window is short or the row sits near the bottom
  useLayoutEffect(() => {
    const root = rootRef.current;
    const side = sideRef.current;
    if (!sub || !root || !side) return;
    const clamp = () => {
      const sideHeight = side.getBoundingClientRect().height || side.offsetHeight;
      const clamped = clampSubmenuTop({
        preferredTop: sub.top,
        rootTop: root.getBoundingClientRect().top,
        sideHeight,
        viewportHeight: window.innerHeight,
      });
      side.style.top = `${clamped}px`;
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [sub]);
  // When any row of a list carries a check or a submenu arrow, non-shortcut rows keep that column
  const keepsEnd = (rows: ProfileMenuItem[], nested: boolean) => profileMenuKeepsEnd(rows, nested);

  const row = (item: ProfileMenuItem, i: number, nested: boolean, end: boolean) => {
    const opens = !nested && !!item.submenu?.length;
    const endSlot = profileMenuRowEndSlot({
      opens,
      checked: item.checked,
      end,
      shortcut: item.shortcut,
    });
    return (
      <Fragment key={`${item.id}-${i}`}>
        {item.divider && <span className="ui-pmc__divider" role="separator" />}
        {item.heading ? (
          <span className="ui-pmc__heading" dir="auto" title={item.label}>
            {item.label}
          </span>
        ) : item.control ? (
          <div className="ui-pmc__control" role="none">
            {item.control}
          </div>
        ) : (
          <button
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={item.checked}
            aria-haspopup={opens ? "menu" : undefined}
            aria-expanded={opens ? sub?.id === item.id : undefined}
            data-sub={opens ? item.id : undefined}
            data-tone={item.tone}
            data-button={item.button}
            aria-label={item.ariaLabel}
            className="ui-pmc__item"
            onClick={(e) => (opens ? (sub?.id === item.id ? setSub(null) : openSub(item.id, e.currentTarget)) : item.onSelect?.())}
            onPointerEnter={(e) => {
              if (nested) return;
              clearTimeout(hoverTimer.current);
              const el = e.currentTarget;
              hoverTimer.current = setTimeout(() => (opens ? openSub(item.id, el) : setSub(null)), opens ? 80 : 160);
            }}
          >
            <span className="ui-pmc__icon">{item.icon}</span>
            <span className="ui-pmc__label" dir="auto" title={item.label}>
              {item.label}
            </span>
            {item.badge && (
              <span className="ui-pmc__badge" dir="auto" title={item.badge}>
                {item.badge}
              </span>
            )}
            {item.note && (
              <span className="ui-pmc__note" dir="auto">
                {item.note}
              </span>
            )}
            {item.value}
            {item.shortcut && <kbd className="ui-pmc__kbd">{item.shortcut}</kbd>}
            {endSlot === "chevron" ? (
              <ChevronIcon />
            ) : endSlot === "check" ? (
              <CheckIcon />
            ) : (
              endSlot === "blank" && <span className="ui-pmc__end" aria-hidden="true" />
            )}
          </button>
        )}
      </Fragment>
    );
  };

  const who = (
    <>
      <span className="ui-pmc__avatar" onErrorCapture={() => setBroken(true)}>
        {avatar && !broken ? avatar : <DefaultAvatar />}
      </span>
      <span className="ui-pmc__who">
        {shownName && (
          <span className="ui-pmc__name-line">
            <span className="ui-pmc__name" dir="auto" title={onUser ? undefined : shownName}>
              {shownName}
            </span>
            {tag}
          </span>
        )}
        <span className="ui-pmc__email" dir="auto" title={onUser ? undefined : email}>
          {email}
        </span>
      </span>
    </>
  );

  return (
    <>
      <style href="ui-profile-menu-clean" precedence="default">
        {css}
      </style>
      <section ref={rootRef} className={["ui-pmc", className].filter(Boolean).join(" ")} data-filled={filled || undefined}>
        <div className="ui-pmc__card">
        <header className="ui-pmc__user" data-button={onUser ? "" : undefined}>
          {onUser ? (
            <button type="button" className="ui-pmc__user-button" onClick={onUser} aria-label={userLabel} title={userLabel}>
              {who}
              <GoIcon />
            </button>
          ) : (
            who
          )}
        </header>

        <div ref={listRef} className="ui-pmc__items" role="menu" aria-label={labels?.menu ?? "Account"} onKeyDown={onKey}>
          {list.map((item, i) => row(item, i, false, keepsEnd(list, false)))}
        </div>

        {footer ? <div className="ui-pmc__setup ui-pmc__footer">{footer}</div> : setup && <SetupProgress {...setup} />}
        </div>
        {subItem && (
          <div
            ref={sideRef}
            data-overlay-layer=""
            className="ui-pmc__side"
            role="menu"
            aria-label={subItem.label}
            style={{ top: sub?.top }}
            onKeyDown={onSideKey}
            onPointerEnter={() => clearTimeout(hoverTimer.current)}
          >
            {subItem.submenu?.map((item, i, all) => row(item, i, true, keepsEnd(all, true)))}
          </div>
        )}
      </section>
    </>
  );
}

/** Compact setup progress as the last row of the card: count, bar and the next step on one line */
function SetupProgress({ done: rawDone, total: rawTotal, next, onContinue }: ProfileSetup) {
  const total = Math.max(0, finite(rawTotal));
  const done = Math.min(total, Math.max(0, finite(rawDone)));
  const ratio = total > 0 ? done / total : 0;
  const percent = Math.round(ratio * 100);
  const open = next && done < total;
  return (
    <div className="ui-pmc__setup">
      <div className="ui-pmc__setup-head">
        <span className="ui-pmc__setup-title">Profile setup</span>
        <span className="ui-pmc__setup-count">
          {count.format(done)}/{count.format(total)}
        </span>
      </div>
      <span
        className="ui-pmc__track"
        role="progressbar"
        aria-label="Profile setup"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <span className="ui-pmc__fill" style={{ transform: `scaleX(${ratio})` }} />
      </span>
      {open && (
        <button type="button" className="ui-pmc__next" onClick={onContinue}>
          <span className="ui-pmc__next-label" dir="auto" title={next}>
            <span className="ui-pmc__next-hint">Next:</span> {next}
          </span>
          <ArrowIcon />
        </button>
      )}
    </div>
  );
}

/* ---------- Icons ---------- */

const Svg = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export const SettingsIcon = () => (
  <Svg>
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" />
  </Svg>
);

export const LanguageIcon = () => (
  <Svg>
    <path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6" />
  </Svg>
);

export const DocsIcon = () => (
  <Svg>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4M16 13H8M16 17H8M10 9H8" />
  </Svg>
);

export const AppsIcon = () => (
  <Svg>
    <rect x="3" y="3" width="7" height="7" rx="1.5" />
    <rect x="3" y="14" width="7" height="7" rx="1.5" />
    <rect x="14" y="14" width="7" height="7" rx="1.5" />
    <path d="M17.5 3v7M14 6.5h7" />
  </Svg>
);

export const LogoutIcon = () => (
  <Svg>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
  </Svg>
);

/** Default avatar: a person icon centered on a soft blue disc */
const DefaultAvatar = () => (
  <svg viewBox="0 0 40 40" aria-hidden="true">
    <circle cx="20" cy="20" r="20" fill="currentColor" opacity="0.1" />
    <circle cx="20" cy="16" r="4.75" fill="currentColor" />
    <path d="M11.5 28.25c.9-4 4.3-6.75 8.5-6.75s7.6 2.75 8.5 6.75c.15.7-.4 1.25-1.1 1.25H12.6c-.7 0-1.25-.55-1.1-1.25Z" fill="currentColor" />
  </svg>
);

const ArrowIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

const CheckIcon = () => (
  <svg className="ui-pmc__check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12.5 10 17.5 19 7" />
  </svg>
);

const GoIcon = () => (
  <svg className="ui-pmc__go" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 16 16 8M9 8h7v7" />
  </svg>
);
const ChevronIcon = () => (
  <svg className="ui-pmc__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 6 6 6-6 6" />
  </svg>
);

const defaultItems: ProfileMenuItem[] = [
  { id: "settings", label: "Settings", icon: <SettingsIcon /> },
  { id: "docs", label: "Docs", icon: <DocsIcon /> },
  { id: "apps", label: "Apps", icon: <AppsIcon />, badge: "New" },
  { id: "logout", label: "Logout", icon: <LogoutIcon /> },
];

/* ---------- Styles ---------- */

export const css = /* css */ `
/* Colors and motion as variables – override them on .ui-pmc */
.ui-pmc {
  --ui-pmc-card: #ffffff;
  --ui-pmc-strong: #000000;
  --ui-pmc-ink: rgba(0, 0, 0, 0.88);
  --ui-pmc-text: rgba(0, 0, 0, 0.61);
  --ui-pmc-muted: rgba(0, 0, 0, 0.45);
  --ui-pmc-faint: rgba(0, 0, 0, 0.27);
  --ui-pmc-icon: rgba(0, 0, 0, 0.447);
  --ui-pmc-line: rgba(0, 0, 0, 0.06);
  --ui-pmc-wash: rgba(0, 0, 0, 0.03);
  --ui-pmc-hover: rgba(0, 0, 0, 0.06);
  --ui-pmc-track: rgba(0, 0, 0, 0.06);
  --ui-pmc-accent: rgba(0, 96, 226, 0.765);
  --ui-pmc-focus: rgba(0, 96, 226, 0.35);
  --ui-pmc-badge: #e11d48;
  --ui-pmc-badge-wash: rgba(225, 29, 72, 0.08);
  /* Strokes are shadows: a 0.5px hairline plus a soft lift, like a popover */
  --ui-pmc-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 12px 28px -10px rgba(0, 0, 0, 0.16), 0 1px 2px 0 rgba(0, 0, 0, 0.05);
  --ui-pmc-ease: cubic-bezier(0.22, 1, 0.36, 1);
  box-sizing: border-box;
  container-type: inline-size;
  width: 100%;
  max-width: calc(260px * var(--ui-scale));
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: calc(13px * var(--ui-scale));
  line-height: calc(20px * var(--ui-scale));
  font-weight: 400;
  color: var(--ui-pmc-ink);
  -webkit-font-smoothing: antialiased;
}
.ui-pmc *, .ui-pmc *::before, .ui-pmc *::after { box-sizing: border-box; }
:where(.ui-pmc) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: left; cursor: pointer; }
:where(.ui-pmc) svg { display: block; flex: none; }

/* One white menu card – the edge is a shadow, not a border */
.ui-pmc__card {
  padding: 4px;
  border-radius: 10px;
  background: var(--ui-pmc-card);
  box-shadow: var(--ui-pmc-shadow);
}

/* The signed-in user, separated from the actions by a hairline */
.ui-pmc__user {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 -4px 4px;
  padding: 8px 12px 10px;
  border-bottom: 0.5px solid var(--ui-pmc-line);
}
.ui-pmc__avatar {
  flex: none;
  width: 32px;
  height: 32px;
  overflow: hidden;
  border-radius: 50%;
  color: var(--ui-pmc-accent);
}
.ui-pmc__avatar > * { display: block; width: 100%; height: 100%; object-fit: cover; }
.ui-pmc__who { display: grid; min-width: 0; }
.ui-pmc__name-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ui-pmc__name {
  min-width: 0;
  overflow: hidden;
  font-weight: 500;
  color: var(--ui-pmc-strong);
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-pmc__email {
  overflow: hidden;
  font-size: calc(12px * var(--ui-scale));
  line-height: calc(16px * var(--ui-scale));
  color: var(--ui-pmc-muted);
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* Actions: quiet rows, a subtle fill on hover that fades out again */
/* The column may shrink, so long labels shorten instead of widening the card; a long list scrolls */
.ui-pmc__items { position: relative; isolation: isolate; --glide-fill-bg: var(--ui-pmc-hover); display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; max-height: 320px; overflow-y: auto; overscroll-behavior: contain; }
.ui-pmc__item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: calc(32px * var(--ui-scale));
  padding: 0 8px;
  border-radius: 6px;
  color: var(--ui-pmc-ink);
  transition: background-color 140ms ease;
}
.ui-pmc__item:hover { background: var(--ui-pmc-hover); transition-duration: 60ms; }
.ui-pmc__item:focus-visible { background: var(--ui-pmc-hover); outline: none; }
.ui-pmc__item:active { background: rgba(0, 0, 0, 0.08); }

.ui-pmc__icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--ui-pmc-icon);
  transition: color 140ms ease;
}
.ui-pmc__icon svg { width: 16px; height: 16px; }
.ui-pmc__icon svg * { vector-effect: non-scaling-stroke; }
.ui-pmc__item:hover .ui-pmc__icon,
.ui-pmc__item:focus-visible .ui-pmc__icon { color: var(--ui-pmc-ink); }

.ui-pmc__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
/* The header as a button, e.g. to edit the profile: a hover fill, and an arrow that fades in */
.ui-pmc__user[data-button] { padding: 4px; }
.ui-pmc__user-button {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 8px;
  transition: background-color 140ms ease;
}
.ui-pmc__user-button:hover, .ui-pmc__user-button:focus-visible { background: var(--ui-pmc-hover); outline: none; transition-duration: 60ms; }
.ui-pmc__go { flex: none; width: 14px; height: 14px; margin-left: auto; color: var(--ui-pmc-muted); opacity: 0; transition: opacity 140ms ease; }
.ui-pmc__user-button:is(:hover, :focus-visible) .ui-pmc__go { opacity: 1; }
.ui-pmc__go * { vector-effect: non-scaling-stroke; }
.ui-pmc__note { flex: none; font-size: calc(12px * var(--ui-scale)); color: var(--ui-pmc-muted); }
.ui-pmc__item[data-tone="quiet"] { color: var(--ui-pmc-text); }
.ui-pmc__item[data-tone="quiet"] .ui-pmc__icon { color: var(--ui-pmc-muted); }
.ui-pmc__item[data-tone="away"] .ui-pmc__label { color: var(--ui-pmc-muted); }
.ui-pmc__item[data-tone="away"] .ui-pmc__icon { opacity: 0.55; }
.ui-pmc__badge {
  flex: none;
  max-width: 50%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  padding: 0 6px;
  border-radius: 5px;
  background: var(--ui-pmc-badge-wash);
  font-size: calc(11px * var(--ui-scale));
  font-weight: 500;
  line-height: calc(18px * var(--ui-scale));
  color: var(--ui-pmc-badge);
}

.ui-pmc { position: relative; }
.ui-pmc__divider { display: block; height: 0.5px; margin: 4px -4px; background: var(--ui-pmc-line); }
.ui-pmc__heading {
  display: block;
  overflow: hidden;
  padding: 6px 8px 2px;
  font-size: calc(12px * var(--ui-scale));
  line-height: calc(16px * var(--ui-scale));
  color: var(--ui-pmc-muted);
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-pmc__control { padding: 4px; }
.ui-pmc__kbd {
  flex: none;
  font: inherit;
  font-size: calc(12px * var(--ui-scale));
  color: var(--ui-pmc-muted);
  font-variant-numeric: tabular-nums;
}
.ui-pmc__check, .ui-pmc__end { flex: none; width: 16px; height: 16px; }
.ui-pmc__check { color: var(--ui-pmc-accent); }
.ui-pmc__check *, .ui-pmc__chevron * { vector-effect: non-scaling-stroke; }
.ui-pmc__chevron { width: 16px; height: 16px; color: var(--ui-pmc-icon); }
.ui-pmc__item[aria-expanded="true"] { background: var(--ui-pmc-hover); }

/* A submenu: a second card beside the first, level with its row */
.ui-pmc__side {
  position: absolute;
  isolation: isolate;
  --glide-fill-bg: var(--ui-pmc-hover);
  z-index: 1;
  left: calc(100% + 4px);
  width: calc(240px * var(--ui-scale));
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  border-radius: 10px;
  background: var(--ui-pmc-card);
  box-shadow: var(--ui-pmc-shadow);
  animation: ui-pmc-side 160ms var(--ui-pmc-ease) both;
}
@keyframes ui-pmc-side { from { opacity: 0; translate: -4px 0; } }
.ui-pmc__footer { padding-bottom: 10px; }

/* Profile setup: the last row of the card, under a hairline */
.ui-pmc__setup {
  margin: 4px -4px -4px;
  padding: 10px 12px 12px;
  border-top: 0.5px solid var(--ui-pmc-line);
}
.ui-pmc__setup:has(.ui-pmc__next) { padding-bottom: 6px; }
.ui-pmc__setup-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: calc(12px * var(--ui-scale));
  line-height: calc(16px * var(--ui-scale));
}
.ui-pmc__setup-title { color: var(--ui-pmc-text); font-weight: 500; }
.ui-pmc__setup-count { font-variant-numeric: tabular-nums; color: var(--ui-pmc-muted); }
.ui-pmc__track {
  display: block;
  height: 4px;
  margin-top: 8px;
  overflow: hidden;
  border-radius: 2px;
  background: var(--ui-pmc-track);
}
.ui-pmc__fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ui-pmc-accent);
  transform-origin: left center;
  scale: 0 1;
  transition: scale 900ms var(--ui-pmc-ease) 150ms;
}
.ui-pmc[data-filled] .ui-pmc__fill { scale: 1 1; }
.ui-pmc__next {
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% + 16px);
  height: calc(28px * var(--ui-scale));
  margin: 6px -8px 0;
  padding: 0 8px;
  border-radius: 6px;
  color: var(--ui-pmc-ink);
  transition: background-color 140ms ease;
}
.ui-pmc__next:hover { background: var(--ui-pmc-wash); }
.ui-pmc__next:focus-visible { outline: 2px solid var(--ui-pmc-focus); outline-offset: 1px; }
.ui-pmc__next-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-pmc__next-hint { color: var(--ui-pmc-muted); }
.ui-pmc__next svg {
  width: 16px;
  height: 16px;
  color: var(--ui-pmc-icon);
  transition: transform 200ms var(--ui-pmc-ease), color 140ms ease;
}
.ui-pmc__next svg * { vector-effect: non-scaling-stroke; }
.ui-pmc__next:hover svg { transform: translateX(2px); color: var(--ui-pmc-ink); }

/* Touch screens: taller rows */
@media (hover: none) and (pointer: coarse) {
  .ui-pmc__item { height: calc(40px * var(--ui-scale)); }
  .ui-pmc__next { height: calc(36px * var(--ui-scale)); }
}
@media (prefers-reduced-motion: reduce) {
  .ui-pmc__item, .ui-pmc__icon, .ui-pmc__fill, .ui-pmc__next, .ui-pmc__next svg { transition: none; }
  .ui-pmc__side { animation: none; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-pmc {
  --ui-pmc-card: #1c1c1e;
  --ui-pmc-strong: #ffffff;
  --ui-pmc-ink: rgba(255, 255, 255, 0.9);
  --ui-pmc-text: rgba(255, 255, 255, 0.62);
  --ui-pmc-muted: rgba(255, 255, 255, 0.46);
  --ui-pmc-faint: rgba(255, 255, 255, 0.3);
  --ui-pmc-icon: rgba(255, 255, 255, 0.46);
  --ui-pmc-line: rgba(255, 255, 255, 0.08);
  --ui-pmc-wash: rgba(255, 255, 255, 0.04);
  --ui-pmc-hover: rgba(255, 255, 255, 0.08);
  --ui-pmc-track: rgba(255, 255, 255, 0.1);
  --ui-pmc-accent: #4d8dff;
  --ui-pmc-focus: rgba(77, 141, 255, 0.45);
  --ui-pmc-badge: #fb7185;
  --ui-pmc-badge-wash: rgba(225, 29, 72, 0.14);
  --ui-pmc-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 1px 2px rgba(0, 0, 0, 0.4);
}
:where(.dark, [data-theme="dark"]) .ui-pmc__item:active { background: rgba(255, 255, 255, 0.1); }
`;
