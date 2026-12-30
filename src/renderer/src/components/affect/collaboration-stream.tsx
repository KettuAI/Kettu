// affectUI Pro - licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createImeCompositionGuard, resolveCollaborationStreamFieldKey } from "@shared/ime-guard";
import { swarmBoardMessageInvolvesMember } from "@shared/swarm";
import { flushSync } from "react-dom";
import { BoardWindow } from "@renderer/features/swarm/board-window";
import { letSmoothScroll } from "@renderer/features/session/scroll-steady";

/*
 * Collaboration Stream – what agents actually say to each other, in a single self-contained file.
 * A quiet transcript, straight on the page: who speaks, who it's for, and the words – nothing else around them.
 *   · every agent has its own small pixel mark in its own color – it twinkles while the agent writes, like Thinking
 *     State, and "Writing…" shimmers
 *   · a quote shows what a message answers, a gray field who it's for; a handoff or a question for you is tagged
 *   · files and tool results are chips – a click opens them in a preview window over the stream
 *   · click a message and it opens in place, downwards, with a card of what's behind it, while the rest fades; pick an agent on top and
 *     only what it says and hears stays
 *   · with onSend, a composer sits under the stream: "@" names agents – typed, or picked from the @ button –, Reply answers a question for you
 *   · live runs: the stream follows the newest message unless you've scrolled up
 * The styles are injected below, so no extra files are needed.
 */

export type StreamKind = "ask" | "reply" | "handoff" | "share" | "question" | "spawn";

export type StreamAgent = {
  id: string;
  name: string;
  /** The model – shown in the agent's tooltip */
  model?: string;
  /** A small mark instead of its pixel mark, e.g. the model maker's logo */
  avatar?: ReactNode;
  /** Its mark's color – left out, one from the palette by its place in the list */
  color?: string;
};

export type StreamAttachment = {
  label: string;
  /** Picks its icon – left out, it's told from the label: "…/" is a folder, ".csv" a table, any other extension a file */
  kind?: "file" | "folder" | "table" | "tool" | "link";
  /** What its preview window shows – a table as CSV, a folder's entries one per line ("…/" for a folder), anything else as text */
  preview?: string;
  /** A short line under its name in the preview, like "4 rows" or "2 KB" */
  meta?: string;
};

export type StreamMessage = {
  id: string;
  /** Who speaks – an agent's id, or "you" */
  from: string;
  /** Who it's for – one agent, several, "all" or "you" */
  to: string | string[];
  /** Additional member ids reached by `to` (such as `#channel` subscribers) for member filtering */
  audience?: string[];
  kind: StreamKind;
  text: string;
  /** Its words on one line, for a quote and a screen reader, when `text` holds markup */
  plain?: string;
  /** When, already formatted – e.g. "14:02" or "2m ago" */
  at?: string;
  /** The message it answers – shown as a quote, a click on it jumps there */
  replyTo?: string;
  /** Still being written – "writing" shimmers and the sender's mark twinkles */
  typing?: boolean;
  attachments?: StreamAttachment[];
  /** What opens under the message when it's clicked: a few facts, and what it used or points to */
  details?: StreamDetails;
};

export type StreamDetails = {
  /** Short facts in a row, e.g. { label: "Model", value: "Opus 5.5" }, tokens, cost, time */
  facts?: { label: string; value: ReactNode }[];
  /** What it used or points to – tools, pages, files – each with an optional logo */
  items?: { label: string; detail?: string; icon?: ReactNode }[];
};

export type CollaborationStreamLabels = {
  everyone: string;
  everyoneLower: string;
  you: string;
  live: string;
  to: string;
  toEveryone: string;
  handoff: string;
  needsYou: string;
  reply: string;
  writing: string;
  emptyLive: string;
  emptyIdle: string;
  newCount: (n: number) => string;
  closePreview: string;
  noPreview: (label: string) => string;
  started: (from: string, to: string) => ReactNode;
};

const defaultLabels: CollaborationStreamLabels = {
  everyone: "Everyone",
  everyoneLower: "everyone",
  you: "You",
  live: "Live",
  to: "to",
  toEveryone: "to everyone",
  handoff: "Handoff",
  needsYou: "Needs you",
  reply: "Reply",
  writing: "Writing…",
  emptyLive: "Waiting for the first message…",
  emptyIdle: "No messages in this run",
  newCount: (n) => `${n} new ↓`,
  closePreview: "Close preview",
  noPreview: (label) => `No preview for ${label}`,
  started: (from, to) => (
    <>
      {from} started <span className="ui-crsc__system-name">{to}</span>
    </>
  ),
};

export type CollaborationStreamProps = {
  agents: StreamAgent[];
  /** The messages in the order they were sent – a "spawn" message shows as a quiet line */
  messages: StreamMessage[];
  /** What the run is about – shown muted next to the title */
  task?: string;
  /** The run is still going – the stream follows new messages */
  live?: boolean;
  /** Controlled id of the picked message – its details open, the rest fades */
  selected?: string | null;
  onSelectedChange?: (id: string | null) => void;
  /** Controlled id of the agent whose messages are picked out */
  focusAgent?: string | null;
  onFocusAgentChange?: (id: string | null) => void;
  /** Keeps focusAgent when clicking outside this component (e.g. shared with sibling lanes) */
  keepFocusOnOutsideClick?: boolean;
  /** Include all agents as tabs even before they speak */
  showAllAgentTabs?: boolean;
  /** The stream scrolls past this height (px) – with a composer it is the stream's fixed height, so the composer never moves */
  maxHeight?: number;
  /** Write into the stream. With it, a composer sits under the stream – "@" names the agents it's for, and a question
   *  for you can be answered right from its message */
  onSend?: (message: { text: string; to: string[]; replyTo?: string }) => void;
  /** The composer's placeholder */
  placeholder?: string;
  /** Draws a message's text, short while it is closed and whole once it is open – left out, plain text */
  renderText?: (message: StreamMessage, open: boolean) => ReactNode;
  /** Companies or products whose name gets its logo in the text, e.g. { Notion: <NotionLogo />, Stripe: <StripeLogo /> } */
  logos?: Record<string, ReactNode>;
  /** Your own mark – left out, a full pixel mark */
  youAvatar?: ReactNode;
  title?: string;
  labels?: Partial<CollaborationStreamLabels>;
  className?: string;
};

/* ---------- Helpers ---------- */

const YOU = "you";
const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const toList = (to: string | string[]) => (Array.isArray(to) ? to : [to]);
/** Twinkle order of a pixel mark – a diagonal wave, as in Thinking State */
const WAVE = [0, 120, 240, 120, 240, 360, 240, 360, 480];
/** Each agent's own pixel mark: a 3×3 pattern, mirrored left to right, from its id – never fewer than five squares */
const pattern = (id: string) => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  for (let k = 0; k < 64; k++) {
    const bits = (h >> (k % 26)) & 63;
    const cells = [0, 1, 2].flatMap((r) => {
      const a = (bits >> (r * 2)) & 1;
      const b = (bits >> (r * 2 + 1)) & 1;
      return [a, b, a];
    });
    if (cells.filter(Boolean).length >= 5) return cells;
    h = (h * 1103515245 + 12345) >>> 0;
  }
  return [1, 0, 1, 0, 1, 0, 1, 0, 1];
};
const FULL = [1, 1, 1, 1, 1, 1, 1, 1, 1];
/** Recipients shown by name – more become "+N" */
const MAX_TO = 3;
/** A long file name keeps its start and its end, so its extension stays */
const middle = (label: string, max = 40) => {
  if (label.length <= max) return label;
  const tail = Math.min(16, Math.floor(max / 2.5));
  return `${label.slice(0, max - tail - 1).trimEnd()}…${label.slice(-tail)}`;
};
/** Each agent's color, in the order they're given – the clean style's accents, a step quieter */
const COLORS = ["rgba(0, 96, 226, 0.78)", "rgba(166, 81, 240, 0.85)", "rgba(20, 179, 240, 0.8)", "rgba(242, 138, 46, 0.82)", "rgba(95, 200, 138, 0.8)", "rgba(238, 62, 158, 0.78)"];

/* ---------- Attachment icons: two grays, like the folder in Agent Checkpoints – drawn for affectUI ---------- */

const FolderIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M1.4 3.1c0-.72.58-1.3 1.3-1.3h1.72c.38 0 .73.19.94.5l.6.9h3.34c.72 0 1.3.58 1.3 1.3V6H1.4Z" fill="currentColor" />
    <path d="M1 6.95C.86 6.3 1.36 5.7 2.02 5.7h7.96c.66 0 1.16.6 1.02 1.25l-.5 2.4a1.3 1.3 0 0 1-1.27 1.05H2.77A1.3 1.3 0 0 1 1.5 9.35Z" fill="currentColor" opacity="0.45" />
  </svg>
);
/** A page in the lighter gray, its folded corner and two lines in the darker one */
const FileIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M3.3 1h3.9L10 3.8v6.4c0 .72-.58 1.3-1.3 1.3H3.3c-.72 0-1.3-.58-1.3-1.3V2.3C2 1.58 2.58 1 3.3 1Z" fill="currentColor" opacity="0.45" />
    <path d="M7.2 1v1.8c0 .55.45 1 1 1H10Z" fill="currentColor" />
    <path d="M4 6.6h4M4 8.6h2.6" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
  </svg>
);
/** A page with a small table on it: four cells in the darker gray */
const TableIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M3.3 1h3.9L10 3.8v6.4c0 .72-.58 1.3-1.3 1.3H3.3c-.72 0-1.3-.58-1.3-1.3V2.3C2 1.58 2.58 1 3.3 1Z" fill="currentColor" opacity="0.45" />
    <path d="M7.2 1v1.8c0 .55.45 1 1 1H10Z" fill="currentColor" />
    <rect x="3.4" y="5.6" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
    <rect x="6.3" y="5.6" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
    <rect x="3.4" y="7.8" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
    <rect x="6.3" y="7.8" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
  </svg>
);
/** Two links of a chain, the back one lighter */
const LinkIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M5.2 7.6 4.4 8.4a1.9 1.9 0 0 1-2.7-2.7l1.6-1.6a1.9 1.9 0 0 1 2.7 0" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" opacity="0.5" />
    <path d="M6.8 4.4l.8-.8a1.9 1.9 0 0 1 2.7 2.7L8.7 7.9a1.9 1.9 0 0 1-2.7 0" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
);
/** A tool: two angle brackets, the slash between them lighter */
const ToolIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M3.8 3.6 1.6 6l2.2 2.4M8.2 3.6 10.4 6 8.2 8.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M6.9 2.8 5.1 9.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" opacity="0.5" />
  </svg>
);
/** What an attachment's window shows: a table, a folder's entries, or its text */
function Preview({ a, noPreview }: { a: StreamAttachment; noPreview: (label: string) => string }) {
  const kind = kindOf(a);
  if (!a.preview) return <p className="ui-crsc__window-empty">{noPreview(a.label)}</p>;
  if (kind === "table") {
    const [head, ...rows] = a.preview
      .trim()
      .split("\n")
      .map((r) => r.split(","));
    return (
      <table className="ui-crsc__sheet">
        <thead>
          <tr>
            {head.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, k) => (
                <td key={k}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (kind === "folder")
    return (
      <ul className="ui-crsc__tree">
        {a.preview
          .trim()
          .split("\n")
          .map((line, i) => {
            const Icon = /\/$/.test(line) ? FolderIcon : FileIcon;
            return (
              <li key={i}>
                <Icon />
                {line}
              </li>
            );
          })}
      </ul>
    );
  // Markdown: its headings read as headings, not as "#"
  if (/\.md$/i.test(a.label))
    return (
      <div className="ui-crsc__doc">
        {a.preview
          .trim()
          .split("\n")
          .filter((line, i, all) => line || !/^#/.test(all[i - 1] ?? ""))
          .map((line, i) => {
            const h = /^#{1,3}\s+(.*)$/.exec(line);
            return h ? (
              <p key={i} className="ui-crsc__doc-h">
                {h[1]}
              </p>
            ) : (
              <p key={i}>{line || "\u00a0"}</p>
            );
          })}
      </div>
    );
  return (
    <pre className="ui-crsc__doc" data-code={/\.(tsx?|jsx?|json|css|py)$/i.test(a.label) || kind === "tool" ? "" : undefined}>
      {a.preview.trim()}
    </pre>
  );
}

const kindOf = (a: StreamAttachment) => a.kind ?? (/\/$/.test(a.label) ? "folder" : /\.(csv|tsv|xlsx?)$/i.test(a.label) ? "table" : "file");
const ATTACH = { file: FileIcon, folder: FolderIcon, table: TableIcon, tool: ToolIcon, link: LinkIcon } as const;

/* ---------- The component ---------- */

export function CollaborationStream({
  agents,
  messages,
  task,
  live = false,
  selected: selectedProp,
  onSelectedChange,
  focusAgent: focusProp,
  onFocusAgentChange,
  keepFocusOnOutsideClick = false,
  showAllAgentTabs = false,
  maxHeight = 520,
  logos,
  renderText,
  onSend,
  placeholder = "Message the agents – @ to name one",
  youAvatar,
  title = "Agent chat",
  labels: ownLabels,
  className,
}: CollaborationStreamProps) {
  const labels = { ...defaultLabels, ...ownLabels };
  const byId = new Map<string, StreamAgent>([...agents.map((a) => [a.id, a] as const), [YOU, { id: YOU, name: labels.you, avatar: youAvatar }]]);
  const nameOf = (id: string) => (id === "all" ? labels.everyoneLower : (byId.get(id)?.name ?? id));
  // An agent's mark: its logo if it has one, else its own pixel pattern – you are a full square
  const Mark = ({ id, busy }: { id: string; busy?: boolean }) => {
    const a = byId.get(id);
    if (a?.avatar)
      return (
        <span className="ui-crsc__logo" data-busy={busy ? "" : undefined} aria-hidden="true">
          {a.avatar}
        </span>
      );
    const cells = id === YOU ? FULL : pattern(id);
    const index = agents.findIndex((x) => x.id === id);
    return (
      <span
        className="ui-crsc__mark"
        data-busy={busy ? "" : undefined}
        data-you={id === YOU ? "" : undefined}
        style={{ "--ui-crsc-c": a?.color ?? (index < 0 ? undefined : COLORS[index % COLORS.length]) } as CSSProperties}
        aria-hidden="true"
      >
        {cells.map((on, i) => (
          <i key={i} data-on={on ? "" : undefined} style={{ animationDelay: `${WAVE[i]}ms` }} />
        ))}
      </span>
    );
  };

  // A company named in a message gets its logo, on a small white square, right before its name
  const names = Object.keys(logos ?? {}).sort((a, b) => b.length - a.length);
  const escape = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameRe = names.length ? new RegExp(`\\b(${names.map(escape).join("|")})\\b`, "g") : null;
  const withLogos = (text: string): ReactNode => {
    if (!nameRe || !logos) return text;
    const parts = text.split(nameRe);
    return parts.map((part, k) =>
      k % 2 ? (
        <span key={k} className="ui-crsc__co">
          <span className="ui-crsc__co-logo" aria-hidden="true">
            {logos[part]}
          </span>
          {part}
        </span>
      ) : (
        part
      ),
    );
  };

  /* ---------- Picking a message or an agent – controlled or not ---------- */

  const [innerSel, setInnerSel] = useState<string | null>(null);
  const selected = selectedProp === undefined ? innerSel : selectedProp;
  const setSelected = (id: string | null) => {
    setInnerSel(id);
    onSelectedChange?.(id);
  };
  const [innerFocus, setInnerFocus] = useState<string | null>(null);
  const focusAgent = focusProp === undefined ? innerFocus : focusProp;
  const setFocusAgent = (id: string | null) => {
    setInnerFocus(id);
    onFocusAgentChange?.(id);
  };

  // The messages shown whole. One stays open when another opens: closing it would move the one just clicked
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set(selected ? [selected] : []));
  const toggle = (id: string) => {
    const open = !opened.has(id);
    const next = new Set(opened);
    if (open) next.add(id);
    else next.delete(id);
    setOpened(next);
    setSelected(open ? id : null);
  };

  // Who's in the stream, in the order they first speak – for the tabs on top
  const order: string[] = [];
  for (const m of messages) if (m.kind !== "spawn" && byId.has(m.from) && !order.includes(m.from)) order.push(m.from);
  if (messages.some((m) => m.from === YOU || toList(m.to).includes(YOU) || Boolean(m.audience?.includes(YOU))) && !order.includes(YOU)) order.unshift(YOU);
  if (showAllAgentTabs) {
    for (const a of agents) if (!order.includes(a.id)) order.push(a.id);
  }

  // A picked message stands alone – everything else fades back, its details open under it
  const byMsg = new Map(messages.map((m) => [m.id, m]));
  const picked = selected && byMsg.has(selected) ? selected : null;
  const activeFocus = focusAgent && order.includes(focusAgent) ? focusAgent : null;
  const involves = (m: StreamMessage, id: string) => swarmBoardMessageInvolvesMember(m, id);
  const keeps = (m: StreamMessage) => (picked ? m.id === picked : activeFocus ? involves(m, activeFocus) : true);
  const picking = !!picked || !!activeFocus;

  /* ---------- Following the newest message ---------- */

  const scrollRef = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const [missed, setMissed] = useState(0);
  const lastCount = useRef(messages.length);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const added = messages.length - lastCount.current;
    lastCount.current = messages.length;
    if (!el) return;
    // A message picked to read keeps its place, also at the end of the stream
    if (atEnd && !picked) el.scrollTo({ top: el.scrollHeight, behavior: reduced() || added <= 0 ? "auto" : "smooth" });
    else if (added > 0) setMissed((n) => n + added);
  }, [messages.length, messages.at(-1)?.typing, maxHeight]); // eslint-disable-line react-hooks/exhaustive-deps
  const readEnd = () => {
    const el = scrollRef.current;
    if (!el) return;
    const end = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setAtEnd(end);
    if (end) setMissed(0);
  };
  // Opening a message grows the stream without a scroll, so whether it is at its end is read again
  useLayoutEffect(readEnd, [opened]);
  const toEnd = () => {
    const el = scrollRef.current;
    if (el) letSmoothScroll(el);
    el?.scrollTo({ top: el.scrollHeight, behavior: reduced() ? "auto" : "smooth" });
    setMissed(0);
  };

  /* ---------- Keyboard: the stream is one tab stop, arrows move between messages ---------- */

  const rowEls = useRef(new Map<string, HTMLDivElement>());
  const [active, setActive] = useState<string | null>(null);
  const activeId = active && byMsg.has(active) ? active : messages.at(-1)?.id;
  const activate = (id: string) => {
    if (rowEls.current.has(id)) setActive(id);
    else flushSync(() => setActive(id));
    return rowEls.current.get(id);
  };
  const onRowKey = (e: KeyboardEvent<HTMLDivElement>, i: number) => {
    const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? messages.length - 1 : -2;
    if (to !== -2) {
      e.preventDefault();
      const m = messages[Math.max(0, Math.min(messages.length - 1, to))];
      activate(m.id)?.focus();
      return;
    }
    // On a link or a button in the message the key is that one's
    if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
      e.preventDefault();
      setFocusAgent(null);
      toggle(messages[i].id);
    }
    if (e.key === "Escape" && picking) {
      e.preventDefault();
      setSelected(null);
      setFocusAgent(null);
    }
  };

  // A quoted message: scroll to it and let it light up for a moment
  const [flash, setFlash] = useState<string | null>(null);
  const jumpTo = (id: string) => {
    const el = activate(id);
    if (!el) return;
    if (scrollRef.current) letSmoothScroll(scrollRef.current);
    el.scrollIntoView({ block: "nearest", behavior: reduced() ? "auto" : "smooth" });
    setFlash(id);
    window.setTimeout(() => setFlash((f) => (f === id ? null : f)), 1400);
  };

  // Messages that come in while you watch fade up; the first picture comes in at once
  const seen = useRef(new Set<string>());
  const mounted = useRef(false);
  const fresh = new Set(mounted.current ? messages.filter((m) => !seen.current.has(m.id)).map((m) => m.id) : []);
  useLayoutEffect(() => {
    mounted.current = true;
    for (const m of messages) seen.current.add(m.id);
  });
  // A click anywhere but the picked message and its card lets it go; a click outside the stream also lets go of the agent
  const rootRef = useRef<HTMLDivElement>(null);

  /* ---------- An attachment opens in a preview window over the stream; Esc or × hands focus back ---------- */
  const previewRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [preview, setPreview] = useState<{ a: StreamAttachment; m: StreamMessage } | null>(null);
  const openPreview = (a: StreamAttachment, m: StreamMessage, el: HTMLElement) => {
    opener.current = el;
    setPreview({ a, m });
  };
  const closePreview = () => {
    setPreview(null);
    opener.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (preview) previewRef.current?.querySelector<HTMLElement>(".ui-crsc__preview-close")?.focus({ preventScroll: true });
  }, [preview]);
  useEffect(() => {
    if (!picking) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Node;
      if (previewRef.current?.contains(t)) return;
      if (picked && !rowEls.current.get(picked)?.contains(t)) setSelected(null);
      if (!keepFocusOnOutsideClick && rootRef.current && !rootRef.current.contains(t)) setFocusAgent(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  });

  /* ---------- Tabs: a single stop – arrows move between them; a fade at an edge says there are more ---------- */
  const tabsRef = useRef<HTMLDivElement>(null);
  const [tabStop, setTabStop] = useState<string | null>(null);
  const [tabsMore, setTabsMore] = useState("");
  const readTabs = () => {
    const el = tabsRef.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabsMore(start && end ? "both" : start ? "start" : end ? "end" : "");
  };
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    readTabs();
    const ro = new ResizeObserver(readTabs);
    ro.observe(el);
    return () => ro.disconnect();
  });
  const onTabsKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const tabs = [...(tabsRef.current?.querySelectorAll<HTMLButtonElement>(".ui-crsc__tab") ?? [])];
    const i = tabs.indexOf(document.activeElement as HTMLButtonElement);
    const rtl = tabsRef.current && getComputedStyle(tabsRef.current).direction === "rtl";
    const next =
      e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : e.key === (rtl ? "ArrowLeft" : "ArrowRight") ? i + 1 : e.key === (rtl ? "ArrowRight" : "ArrowLeft") ? i - 1 : null;
    if (next === null || i < 0) return;
    e.preventDefault();
    const t = tabs[Math.max(0, Math.min(tabs.length - 1, next))];
    t.focus();
    t.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  // A question for you stays open until you answer it
  const answered = new Set(messages.filter((m) => m.from === YOU && m.replyTo).map((m) => m.replyTo));
  const needsYou = (m: StreamMessage) => m.kind === "question" && !m.typing && toList(m.to).includes(YOU) && !answered.has(m.id);

  /* ---------- The composer: "@" names agents, a reply answers one message ---------- */

  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const [reply, setReply] = useState<StreamMessage | null>(null);
  const [query, setQuery] = useState<string | null>(null);
  // The @ button opens the agents without typing anything – an @ only lands in the text once one is picked
  const [pick, setPick] = useState(false);
  const [hit, setHit] = useState(0);
  const replyTo = (m: StreamMessage) => {
    setReply(m);
    setSelected(null);
    requestAnimationFrame(() => fieldRef.current?.focus());
  };
  // The word being typed after "@", if any – it filters the agents in the menu
  const readQuery = (el: HTMLTextAreaElement) => {
    const before = el.value.slice(0, el.selectionStart ?? el.value.length);
    const q = /(?:^|\s)@([^\s@]*)$/.exec(before);
    setQuery(q ? q[1] : null);
    setHit(0);
  };
  const hits = pick ? agents.slice(0, 6) : query === null ? [] : agents.filter((a) => a.name.toLowerCase().includes(query.toLowerCase())).slice(0, 6);
  const menu = (pick || query !== null) && hits.length > 0;
  const mention = (a: StreamAgent) => {
    const el = fieldRef.current;
    if (!el) return;
    const at = el.selectionStart ?? draft.length;
    const typed = draft.slice(0, at);
    // From the button: the name goes in at the caret; typed: it completes the word after "@"
    const before = pick ? `${typed}${typed && !/\s$/.test(typed) ? " " : ""}@${a.name} ` : typed.replace(/@([^\s@]*)$/, `@${a.name} `);
    const next = before + draft.slice(at);
    setDraft(next);
    setQuery(null);
    setPick(false);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  };
  // Who it goes to: every agent named with @ – longest names first, so "Code" doesn't steal "Coder" – or the one answered
  const named = [...agents].sort((a, b) => b.name.length - a.name.length).filter((a) => draft.toLowerCase().includes(`@${a.name.toLowerCase()}`));
  const targets = [...new Set([...(reply ? [reply.from] : []), ...agents.filter((a) => named.includes(a)).map((a) => a.id)])].filter((id) => id !== YOU);
  const send = () => {
    const text = draft.trim();
    if (!text || !onSend) return;
    onSend({ text, to: targets.length ? targets : ["all"], replyTo: reply?.id });
    setDraft("");
    setReply(null);
    setQuery(null);
    setPick(false);
  };
  const [fieldIme] = useState(createImeCompositionGuard);
  const onFieldKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = resolveCollaborationStreamFieldKey(e, {
      menuOpen: menu,
      hasReply: Boolean(reply),
      imeGuard: fieldIme,
    });
    if (action === "none") return;
    e.preventDefault();
    if (action === "menu_next" || action === "menu_prev") {
      setHit((h) => (h + (action === "menu_next" ? 1 : hits.length - 1)) % hits.length);
      return;
    }
    if (action === "menu_select") {
      mention(hits[hit]);
      return;
    }
    if (action === "menu_close") {
      setQuery(null);
      setPick(false);
      return;
    }
    if (action === "clear_reply") {
      setReply(null);
      return;
    }
    if (action === "send") {
      send();
    }
  };

  const activeTabStop = tabStop && order.includes(tabStop) ? tabStop : null;

  return (
    <div ref={rootRef} className={["ui-crsc", className].filter(Boolean).join(" ")} data-picking={picking ? "" : undefined}>
      <style href="ui-collaboration-stream-clean" precedence="default">
        {css}
      </style>

      {/* On top only the agents, as quiet tabs – one picks out what it says and hears – and a small "Live" */}
      <div className="ui-crsc__top">
        <div
          ref={tabsRef}
          className="ui-crsc__tabs"
          role="toolbar"
          aria-label={task ? `${title}: ${task} – show messages of` : `${title} – show messages of`}
          data-more={tabsMore || undefined}
          onScroll={readTabs}
          onKeyDown={onTabsKey}
        >
          <button
            type="button"
            className="ui-crsc__tab"
            aria-pressed={!activeFocus}
            tabIndex={activeTabStop === null ? 0 : -1}
            onFocus={() => setTabStop(null)}
            onClick={() => (setFocusAgent(null), setSelected(null))}
          >
            {labels.everyone}
          </button>
          {order.map((id) => (
            <button
              key={id}
              type="button"
              className="ui-crsc__tab"
              aria-pressed={activeFocus === id}
              tabIndex={activeTabStop === id ? 0 : -1}
              onFocus={() => setTabStop(id)}
              title={byId.get(id)?.model ? `${nameOf(id)} · ${byId.get(id)?.model}` : nameOf(id)}
              onClick={() => {
                setSelected(null);
                setFocusAgent(activeFocus === id ? null : id);
              }}
            >
              <Mark id={id} />
              <span className="ui-crsc__tab-name" dir="auto">
                {nameOf(id)}
              </span>
            </button>
          ))}
        </div>
        {live && (
          <span className="ui-crsc__live">
            <span className="ui-crsc__pulse" aria-hidden="true" />
            {labels.live}
          </span>
        )}
      </div>

      {/* The stream and its "new" pill – the pill sits at the stream's foot, never on the composer */}
      <div className="ui-crsc__panel">
        <div ref={scrollRef} className="ui-crsc__scroll" style={onSend ? { height: maxHeight } : { maxHeight }} onScroll={readEnd}>
          {messages.length === 0 ? (
            <p className="ui-crsc__empty">{live ? labels.emptyLive : labels.emptyIdle}</p>
          ) : (
            <BoardWindow messages={messages} activeId={activeId} maxHeight={maxHeight} title={title} live={live}>
              {(m, i) => {
                const to = toList(m.to);
                const toText = to.includes("all") ? labels.everyoneLower : to.map(nameOf).join(", ");
                const prev = messages[i - 1];
                // A run of messages from the same sender to the same receiver shares one name line
                const same = !!prev && prev.kind !== "spawn" && m.kind !== "spawn" && prev.from === m.from && toList(prev.to).join() === to.join() && !prev.typing;
                const common = {
                  ref: (el: HTMLDivElement | null) => {
                    if (el) rowEls.current.set(m.id, el);
                    else rowEls.current.delete(m.id);
                  },
                  tabIndex: activeId === m.id ? 0 : -1,
                  "data-fresh": fresh.has(m.id) ? "" : undefined,
                  "data-kept": picking ? (keeps(m) ? "" : undefined) : undefined,
                  onFocus: (e: FocusEvent<HTMLDivElement>) => e.target === e.currentTarget && setActive(m.id),
                  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => onRowKey(e, i),
                  onClick: (e: MouseEvent<HTMLDivElement>) => {
                    // What a menu of the text opened outside the message is no press on it
                    if (!e.currentTarget.contains(e.target as Node)) return;
                    setActive(m.id);
                    // A link or a button in the text does its own, and selecting words opens and closes nothing
                    const own = (e.target as Element).closest("a, button, summary, input");
                    if (own && own !== e.currentTarget) return;
                    if (window.getSelection()?.isCollapsed === false) return;
                    if (!keepFocusOnOutsideClick) setFocusAgent(null);
                    toggle(m.id);
                  },
                };
                if (m.kind === "spawn")
                  return (
                    <div key={m.id} {...common} className="ui-crsc__system" aria-label={`${nameOf(m.from)} started ${toText}: ${m.plain ?? m.text}`}>
                      <span className="ui-crsc__system-text" dir="auto" title={m.plain ?? m.text}>
                        {labels.started(nameOf(m.from), toText)}
                      </span>
                    </div>
                  );
                // The quote shows when what it answers isn't right above it – an answer to the last message needs none
                const quoted = m.replyTo && m.replyTo !== prev?.id ? byMsg.get(m.replyTo) : undefined;
                return (
                  <div
                    key={m.id}
                    {...common}
                    className="ui-crsc__msg"
                    data-you={m.from === YOU ? "" : undefined}
                    data-flash={flash === m.id ? "" : undefined}
                    data-same={same ? "" : undefined}
                    data-typing={m.typing ? "" : undefined}
                    data-selected={selected === m.id ? "" : undefined}
                    data-open={opened.has(m.id) ? "" : undefined}
                    aria-current={selected === m.id ? "true" : undefined}
                    aria-label={`${nameOf(m.from)} to ${toText}${m.at ? `, ${m.at}` : ""}: ${m.typing ? labels.writing : (m.plain ?? m.text)}`}
                  >
                    <span className="ui-crsc__side">{!same && <Mark id={m.from} busy={m.typing} />}</span>
                    <div className="ui-crsc__body">
                      {!same && (
                        <div className="ui-crsc__head">
                          <span className="ui-crsc__from" dir="auto">
                            {nameOf(m.from)}
                          </span>
                          {/* Who it's for stays out of the bubble – the quote shows what it answers; a handoff says so */}
                          {m.kind === "handoff" && <span className="ui-crsc__tag">{labels.handoff}</span>}
                          {needsYou(m) && <span className="ui-crsc__needs">{labels.needsYou}</span>}
                          {needsYou(m) && onSend && (
                            <button
                              type="button"
                              className="ui-crsc__reply"
                              tabIndex={activeId === m.id ? 0 : -1}
                              aria-label={`${labels.reply} ${nameOf(m.from)}`}
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                replyTo(m);
                              }}
                            >
                              {labels.reply}
                            </button>
                          )}
                          {m.at && !m.typing && <span className="ui-crsc__at">{m.at}</span>}
                        </div>
                      )}
                      {/* What it answers, like a quoted reply: who said it and how it began – a click jumps there */}
                      {quoted && (
                        <button
                          type="button"
                          className="ui-crsc__quote"
                          tabIndex={-1}
                          aria-label={`Replying to ${nameOf(quoted.from)}: ${quoted.plain ?? quoted.text}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            jumpTo(quoted.id);
                          }}
                        >
                          <span className="ui-crsc__quote-name" dir="auto">
                            {/* "to" when it answers the one it's for – the usual case */}
                            {to.includes(quoted.from) && <span className="ui-crsc__quote-to">{labels.to}</span>}
                            <Mark id={quoted.from} />
                            {nameOf(quoted.from)}
                          </span>
                          <span className="ui-crsc__quote-text" dir="auto">
                            {quoted.plain ?? quoted.text}
                          </span>
                        </button>
                      )}
                      {/* Nothing quoted: the same gray field says who it's for – just the name */}
                      {!quoted && !same && (
                        <span className="ui-crsc__quote" data-only="">
                          <span className="ui-crsc__quote-name" dir="auto">
                            <span className="ui-crsc__quote-to">{labels.to}</span>
                            {to.includes("all")
                              ? labels.everyone
                              : to.slice(0, to.length > MAX_TO ? MAX_TO - 1 : MAX_TO).map((t) => (
                                  <span key={t} className="ui-crsc__quote-who">
                                    {!t.startsWith("#") && <Mark id={t} />}
                                    {nameOf(t)}
                                  </span>
                                ))}
                            {/* More than fit: the rest as a count, every name in its tooltip */}
                            {!to.includes("all") && to.length > MAX_TO && (
                              <span className="ui-crsc__quote-more" title={to.map(nameOf).join(", ")}>
                                +{to.length - MAX_TO + 1}
                              </span>
                            )}
                          </span>
                        </span>
                      )}
                      {m.typing ? (
                        <span className="ui-crsc__shimmer">
                          {labels.writing}
                          <span className="ui-crsc__shimmer-glint" aria-hidden="true">
                            <span>{labels.writing}</span>
                          </span>
                        </span>
                      ) : (
                        m.text && (
                          <div className="ui-crsc__text" dir="auto">
                            {renderText ? renderText(m, opened.has(m.id)) : withLogos(m.text)}
                          </div>
                        )
                      )}
                      {!m.typing && m.attachments && m.attachments.length > 0 && (
                        <div className="ui-crsc__files" dir="auto">
                          {m.attachments.map((a, k) => {
                            const Icon = ATTACH[kindOf(a)];
                            return (
                              <button
                                key={k}
                                type="button"
                                className="ui-crsc__file"
                                title={a.label}
                                aria-label={`Open ${a.label}`}
                                aria-haspopup="dialog"
                                tabIndex={activeId === m.id ? 0 : -1}
                                onKeyDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openPreview(a, m, e.currentTarget);
                                }}
                              >
                                <Icon />
                                <span className="ui-crsc__file-name" dir="auto">
                                  {kindOf(a) === "link" || kindOf(a) === "tool" ? a.label : middle(a.label)}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {/* Picked: a card opens under the message, over the ones below it, with what's behind it */}
                    {m.details && (
                      <div className="ui-crsc__more" data-open={selected === m.id ? "" : undefined} inert={selected === m.id ? undefined : true}>
                        <div className="ui-crsc__card" onClick={(e) => e.stopPropagation()}>
                          {m.details.facts && m.details.facts.length > 0 && (
                            <dl className="ui-crsc__facts">
                              {m.details.facts.map((f, k) => (
                                <div key={k}>
                                  <dt>{f.label}</dt>
                                  <dd>{f.value}</dd>
                                </div>
                              ))}
                            </dl>
                          )}
                          {m.details.items && m.details.items.length > 0 && (
                            <ul className="ui-crsc__items">
                              {m.details.items.map((it, k) => (
                                <li key={k} className="ui-crsc__item">
                                  <span className="ui-crsc__tile" aria-hidden="true">
                                    {it.icon ?? <span className="ui-crsc__tile-dot" />}
                                  </span>
                                  <span className="ui-crsc__item-label" dir="auto" title={it.label}>
                                    {it.label}
                                  </span>
                                  {it.detail && (
                                    <span className="ui-crsc__item-detail" dir="auto" title={it.detail}>
                                      {it.detail}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              }}
            </BoardWindow>
          )}
        </div>
        {missed > 0 && (
          <button type="button" className="ui-crsc__new" onClick={toEnd}>
            {labels.newCount(missed)}
          </button>
        )}
      </div>

      {onSend && (
        <div className="ui-crsc__composer">
          {/* "@" opens the agents to name, right above the field */}
          {menu && (
            <ul className="ui-crsc__menu" role="listbox" aria-label="Agents">
              {hits.map((a, k) => (
                <li
                  key={a.id}
                  role="option"
                  aria-selected={k === hit}
                  className="ui-crsc__option"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    mention(a);
                  }}
                  onPointerEnter={() => setHit(k)}
                >
                  <Mark id={a.id} />
                  <span dir="auto">{a.name}</span>
                  {a.model && <span className="ui-crsc__option-model">{a.model}</span>}
                </li>
              ))}
            </ul>
          )}
          <div className="ui-crsc__write" onClick={() => fieldRef.current?.focus()}>
            {/* Answering a message: it shows as a quote, like in the stream – × lets it go */}
            {reply && (
              <div className="ui-crsc__quote ui-crsc__quote--draft">
                <span className="ui-crsc__quote-name" dir="auto">
                  <span className="ui-crsc__quote-to">{labels.to}</span>
                  <Mark id={reply.from} />
                  {nameOf(reply.from)}
                  <button type="button" className="ui-crsc__unreply" aria-label="Don't reply to this message" onClick={() => setReply(null)}>
                    ×
                  </button>
                </span>
                <span className="ui-crsc__quote-text" dir="auto">
                  {reply.plain ?? reply.text}
                </span>
              </div>
            )}
            <textarea
              ref={fieldRef}
              className="ui-crsc__field"
              rows={1}
              value={draft}
              placeholder={reply ? `Answer ${nameOf(reply.from)}…` : placeholder}
              aria-label="Message the agents"
              aria-autocomplete="list"
              aria-expanded={menu}
              onChange={(e) => {
                setDraft(e.target.value);
                setPick(false);
                readQuery(e.target);
              }}
              onBlur={() => {
                fieldIme.reset();
                setPick(false);
              }}
              onCompositionStart={() => fieldIme.onCompositionStart()}
              onCompositionEnd={() => fieldIme.onCompositionEnd()}
              onSelect={(e) => readQuery(e.currentTarget)}
              onKeyDown={onFieldKey}
            />
            <div className="ui-crsc__tools">
              <button
                type="button"
                className="ui-crsc__at-btn"
                aria-label="Name an agent"
                aria-expanded={pick}
                // Keeps the caret in the field, so a second click finds the list open and closes it
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  fieldRef.current?.focus();
                  setQuery(null);
                  setHit(0);
                  setPick((p) => !p);
                }}
              >
                @
              </button>
              {/* Who it goes to: the agents named with @, or the one you answer */}
              <span className="ui-crsc__for">
                {targets.length ? (
                  <>
                    {labels.to}{" "}
                    {targets.slice(0, targets.length > MAX_TO ? MAX_TO - 1 : MAX_TO).map((id) => (
                      <span key={id} className="ui-crsc__for-who">
                        <Mark id={id} />
                        {nameOf(id)}
                      </span>
                    ))}
                    {targets.length > MAX_TO && (
                      <span className="ui-crsc__for-more" title={targets.map(nameOf).join(", ")}>
                        +{targets.length - MAX_TO + 1}
                      </span>
                    )}
                  </>
                ) : (
                  labels.toEveryone
                )}
              </span>
              <button type="button" className="ui-crsc__send" aria-label="Send" disabled={!draft.trim()} onClick={send}>
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M12 5.5V19" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M18 11C18 11 13.5811 5.00001 12 5C10.4188 4.99999 6 11 6 11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div
          className="ui-crsc__preview"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) closePreview();
          }}
        >
          <div
            ref={previewRef}
            className="ui-crsc__window"
            role="dialog"
            aria-modal="true"
            aria-label={preview.a.label}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closePreview();
              } else if (e.key === "Tab") {
                // Focus stays in the window while it's open
                const els = [...(previewRef.current?.querySelectorAll<HTMLElement>("button, [tabindex='0']") ?? [])];
                const i = els.indexOf(document.activeElement as HTMLElement);
                if (e.shiftKey ? i <= 0 : i === els.length - 1) {
                  e.preventDefault();
                  els[e.shiftKey ? els.length - 1 : 0]?.focus();
                }
              }
            }}
          >
            <div className="ui-crsc__window-head">
              <span className="ui-crsc__window-icon">
                {(() => {
                  const Icon = ATTACH[kindOf(preview.a)];
                  return <Icon />;
                })()}
              </span>
              <span className="ui-crsc__window-title">
                <span className="ui-crsc__window-name" dir="auto">
                  {preview.a.label}
                </span>
                <span className="ui-crsc__window-meta">
                  <Mark id={preview.m.from} />
                  {nameOf(preview.m.from)}
                  {preview.m.at && <> · {preview.m.at}</>}
                  {preview.a.meta && <> · {preview.a.meta}</>}
                </span>
              </span>
              <button type="button" className="ui-crsc__preview-close" aria-label={labels.closePreview} onClick={closePreview}>
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M18 6L6 18M6 6L18 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="ui-crsc__window-body" tabIndex={0}>
              <Preview a={preview.a} noPreview={labels.noPreview} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const css = /* css */ `
/* Colors and motion as variables – override them on .ui-crsc */
.ui-crsc {
  --ui-crsc-card: var(--aui-surface, #ffffff);
  --ui-crsc-strong: var(--aui-ink, #000000);
  --ui-crsc-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-crsc-text: var(--aui-muted, rgba(0, 0, 0, 0.61));
  --ui-crsc-muted: var(--aui-muted, rgba(0, 0, 0, 0.45));
  --ui-crsc-faint: var(--aui-placeholder, rgba(0, 0, 0, 0.27));
  --ui-crsc-pixel: rgba(0, 0, 0, 0.32);
  --ui-crsc-fill: var(--aui-subtle, rgba(0, 0, 0, 0.05));
  --ui-crsc-well: rgba(0, 0, 0, 0.035);
  /* Your own messages: on the right, in a very light gray with a hairline – they read apart from the agents' */
  --ui-crsc-you: rgba(0, 0, 0, 0.022);
  --ui-crsc-you-line: var(--aui-border, rgba(0, 0, 0, 0.05));
  --ui-crsc-line: var(--aui-border, rgba(0, 0, 0, 0.08));
  --ui-crsc-scrim: rgba(250, 250, 250, 0.72);
  --ui-crsc-accent: rgba(0, 96, 226, 0.765);
  /* Strokes are shadows: a 0.5px hairline plus a soft lift */
  --ui-crsc-shadow: 0 0 0 0.5px var(--aui-border, rgba(0, 0, 0, 0.06)), 0 1px 1px -1px rgba(0, 0, 0, 0.1), 0 1px 2px 0 rgba(0, 0, 0, 0.05);
  --ui-crsc-shadow-hover: 0 0 0 0.5px var(--aui-border-strong, rgba(0, 0, 0, 0.1)), 0 2px 6px -2px rgba(0, 0, 0, 0.12);
  /* A floating card: the same 0.5px hairline, a deeper soft shadow under it */
  --ui-crsc-pop: 0 0 0 0.5px var(--aui-border, rgba(0, 0, 0, 0.08)), 0 12px 28px -10px rgba(0, 0, 0, 0.18), 0 1px 2px rgba(0, 0, 0, 0.05);
  --ui-crsc-shine: rgba(255, 255, 255, 0.82);
  --ui-crsc-solid: var(--aui-primary, rgba(0, 0, 0, 0.88));
  --ui-crsc-on-solid: var(--aui-on-primary, #fcfcfc);
  --ui-crsc-wait-bg: #ff9c0029;
  --ui-crsc-wait-fg: var(--aui-warning, #b25e00);
  --ui-crsc-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-crsc-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
  position: relative;
  box-sizing: border-box;
  width: 100%;
  container-type: inline-size;
  /* No card: it sits straight on the page */
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: calc(13px * var(--ui-scale));
  font-weight: 400;
  line-height: calc(20px * var(--ui-scale));
  color: var(--ui-crsc-ink);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-crsc *, .ui-crsc *::before, .ui-crsc *::after { box-sizing: border-box; }
:where(.ui-crsc) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-crsc button:focus-visible { outline: 2px solid var(--ui-crsc-focus); outline-offset: 2px; }
:where(.ui-crsc) p { margin: 0; }
:where(.ui-crsc) svg { display: block; flex: none; }

/* ----- A quiet "Live" next to the tabs ----- */
.ui-crsc__live { display: inline-flex; flex: none; align-items: center; gap: 6px; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-muted); }
.ui-crsc__pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--ui-crsc-accent); animation: ui-crsc-pulse 1400ms ease-in-out infinite; }

/* ----- The agents as tabs: just words, the picked one darker ----- */
.ui-crsc__top { display: flex; align-items: center; gap: 12px; min-width: 0; padding-bottom: 4px; }
.ui-crsc__tabs { display: flex; flex: 1; gap: 2px; min-width: 0; margin-left: -8px; overflow-x: auto; scrollbar-width: none; }
.ui-crsc__tabs::-webkit-scrollbar { display: none; }
.ui-crsc__tabs[data-more="end"] { -webkit-mask: linear-gradient(to right, #000 calc(100% - 32px), transparent); mask: linear-gradient(to right, #000 calc(100% - 32px), transparent); }
.ui-crsc__tabs[data-more="start"] { -webkit-mask: linear-gradient(to right, transparent, #000 32px); mask: linear-gradient(to right, transparent, #000 32px); }
.ui-crsc__tabs[data-more="both"] { -webkit-mask: linear-gradient(to right, transparent, #000 32px, #000 calc(100% - 32px), transparent); mask: linear-gradient(to right, transparent, #000 32px, #000 calc(100% - 32px), transparent); }
.ui-crsc__tab-name { max-width: calc(160px * var(--ui-scale)); overflow: hidden; text-overflow: ellipsis; }
.ui-crsc__tab { display: inline-flex; flex: none; align-items: center; gap: 7px; height: calc(28px * var(--ui-scale)); padding: 0 8px; border-radius: calc(var(--aui-radius-sm, 5px) + 2px); font-size: calc(12.5px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-muted); white-space: nowrap; transition: color 160ms ease, background-color 160ms ease; }
.ui-crsc__tab:hover { color: var(--ui-crsc-text); }
.ui-crsc__tab[aria-pressed="true"] { background: var(--ui-crsc-fill); color: var(--ui-crsc-ink); }
.ui-crsc .ui-crsc__tab:focus-visible { outline-offset: -2px; }

/* ----- Marks: a 3×3 pixel pattern per agent, gray – blue and twinkling while it writes ----- */
.ui-crsc__mark { display: grid; flex: none; grid-template-columns: repeat(3, 3px); grid-auto-rows: 3px; gap: 1.5px; place-content: center; width: 16px; height: 16px; }
/* Every agent in its own color; while it writes, a wave twinkles across its squares like Thinking State's mark */
.ui-crsc__mark i { border-radius: 0.75px; background: var(--ui-crsc-c, var(--ui-crsc-pixel)); opacity: 0; transition: opacity 240ms ease; }
.ui-crsc__mark i[data-on] { opacity: 1; }
.ui-crsc__mark[data-you] i { background: var(--ui-crsc-ink); }
.ui-crsc__mark[data-busy] i { animation: ui-crsc-pixel 1.2s ease-in-out infinite both; }
.ui-crsc__mark[data-busy] i:not([data-on]) { opacity: 0.16; }
.ui-crsc__logo { display: grid; flex: none; place-items: center; width: 16px; height: 16px; }
.ui-crsc__logo > svg { width: 14px; height: 14px; }
.ui-crsc__logo[data-busy] { animation: ui-crsc-pulse 1200ms ease-in-out infinite; }

/* ----- The stream ----- */
/* The stream fades out at both ends – under the tabs and above what's below – instead of being cut; the first and
   last message sit clear of the fades */
.ui-crsc__panel { position: relative; }
.ui-crsc__scroll { margin: 0 -8px; padding: 0 8px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; -webkit-mask: linear-gradient(transparent, #000 24px, #000 calc(100% - 24px), transparent); mask: linear-gradient(transparent, #000 24px, #000 calc(100% - 24px), transparent); }
.ui-crsc__stream { display: grid; padding: 18px 0 20px; }
/* Picking a message or an agent: everything else fades back */
.ui-crsc[data-picking] :is(.ui-crsc__msg, .ui-crsc__system):not([data-kept]) { opacity: 0.3; }

.ui-crsc__msg { display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 10px; align-items: start; margin: 0 -8px; padding: 4px 8px; border-radius: 14px; outline: none; cursor: pointer; transition: opacity 240ms ease; }
/* Several from the same sender to the same receiver read as one: the next bubble sits close under the last */
/* Yours sit on the right in gray, without the mark – the agents' stay on the left */
.ui-crsc__msg[data-you] { grid-template-columns: minmax(0, 1fr); }
.ui-crsc__msg[data-you] > .ui-crsc__side { display: none; }
.ui-crsc__msg[data-you] .ui-crsc__body { justify-self: end; background: var(--ui-crsc-you); box-shadow: inset 0 0 0 1px var(--ui-crsc-you-line); }
/* A quote in your bubble stands on white */
.ui-crsc__msg[data-you] .ui-crsc__quote { background: var(--ui-crsc-card); }
.ui-crsc__msg[data-you]:hover .ui-crsc__body, .ui-crsc__msg[data-you][data-selected] .ui-crsc__body { box-shadow: inset 0 0 0 1px var(--ui-crsc-you-line); filter: brightness(0.985); }
.ui-crsc__msg[data-same] { margin-top: -2px; }
/* Keyboard focus on a message: the ring sits around its bubble; on a quiet line, just inside the row */
.ui-crsc .ui-crsc__msg:focus-visible { outline: none; }
.ui-crsc__msg:focus-visible .ui-crsc__body { outline: 2px solid var(--ui-crsc-focus); outline-offset: 2px; }
.ui-crsc .ui-crsc__system:focus-visible { outline: 2px solid var(--ui-crsc-focus); outline-offset: -2px; }
/* Controls inside a bubble or a field: the ring sits just inside, so it isn't cut */
.ui-crsc .ui-crsc__quote:focus-visible { outline-offset: -2px; }
.ui-crsc__window-body:focus-visible { outline: 2px solid var(--ui-crsc-focus); outline-offset: -2px; }
.ui-crsc__side { display: grid; height: calc(38px * var(--ui-scale)); place-items: center; }
/* The bubble: white with a hairline, so it reads as a message on any page */
.ui-crsc__body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px; justify-self: start; min-width: 0; max-width: min(100%, 560px); padding: 10px 12px 11px; border-radius: 12px; background: var(--ui-crsc-card); box-shadow: var(--aui-shadow-card, var(--ui-crsc-shadow)); transition: box-shadow 200ms ease; }
.ui-crsc__msg:hover .ui-crsc__body, .ui-crsc__msg[data-selected] .ui-crsc__body { box-shadow: var(--ui-crsc-shadow-hover); }
/* Jumped to from a quote: it lights up for a moment */
.ui-crsc__msg[data-flash] .ui-crsc__body { animation: ui-crsc-flash 1400ms ease both; }
/* A quoted reply: a gray bar, who said it, how it began */
.ui-crsc__quote { display: grid; gap: 1px; min-width: 0; margin: 0; padding: 5px 10px 6px 8px; border-radius: 8px; background: var(--ui-crsc-well); text-align: left; transition: background-color 140ms ease; }
.ui-crsc__quote:not([data-only]):hover { background: var(--ui-crsc-fill); }
.ui-crsc__quote[data-only] { justify-self: start; padding: 4px 10px 4px 8px; }
.ui-crsc__quote-to { margin-right: -1px; font-weight: 400; color: var(--ui-crsc-muted); }
.ui-crsc__quote-who { display: inline-flex; align-items: center; gap: 6px; }
.ui-crsc__quote-who + .ui-crsc__quote-to { margin-right: -1px; font-weight: 400; color: var(--ui-crsc-muted); }
.ui-crsc__quote-who { margin-left: 8px; }
.ui-crsc__quote-who { min-width: 0; }
.ui-crsc__quote-more, .ui-crsc__for-more { flex: none; margin-left: 8px; color: var(--ui-crsc-muted); font-variant-numeric: tabular-nums; }
.ui-crsc__quote-name { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; font-size: calc(11.5px * var(--ui-scale)); font-weight: 500; line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-text); white-space: nowrap; }
.ui-crsc__quote-name .ui-crsc__mark { transform: scale(0.8); margin: 0 -1px 0 -3.5px; }
.ui-crsc__quote-text { overflow: hidden; font-size: calc(12px * var(--ui-scale)); line-height: calc(17px * var(--ui-scale)); color: var(--ui-crsc-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-crsc__head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.ui-crsc__from { flex: 0 1 auto; min-width: 0; overflow: hidden; font-weight: 500; color: var(--ui-crsc-ink); white-space: nowrap; text-overflow: ellipsis; transition: color 160ms ease; }
.ui-crsc__tag { flex: none; align-self: center; height: calc(18px * var(--ui-scale)); padding: 0 6px; border-radius: var(--aui-radius-sm, 5px); background: var(--ui-crsc-fill); font-size: calc(11px * var(--ui-scale)); font-weight: 500; line-height: calc(18px * var(--ui-scale)); color: var(--ui-crsc-text); }
.ui-crsc__needs { flex: none; align-self: center; height: calc(18px * var(--ui-scale)); padding: 0 6px; border-radius: var(--aui-radius-sm, 5px); background: var(--ui-crsc-wait-bg); font-size: calc(11px * var(--ui-scale)); font-weight: 500; line-height: calc(18px * var(--ui-scale)); color: var(--ui-crsc-wait-fg); }
.ui-crsc__at { flex: none; margin-left: auto; padding-left: 12px; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-faint); font-variant-numeric: tabular-nums; }
.ui-crsc__text { display: -webkit-box; overflow: hidden; overflow-wrap: anywhere; color: var(--ui-crsc-text); -webkit-line-clamp: 3; -webkit-box-orient: vertical; transition: color 160ms ease; }
/* Hover: nothing fills – the words just darken a little */
.ui-crsc__msg:hover .ui-crsc__text, .ui-crsc__msg[data-selected] .ui-crsc__text { color: var(--ui-crsc-ink); }
.ui-crsc__msg[data-open] .ui-crsc__text { display: block; -webkit-line-clamp: unset; }
.ui-crsc__files { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 1px; font-size: calc(12px * var(--ui-scale)); line-height: calc(18px * var(--ui-scale)); color: var(--ui-crsc-text); }
/* Attachments: soft gray chips – a click opens them */
.ui-crsc__file { display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%; height: calc(24px * var(--ui-scale)); padding: 0 8px 0 7px; border-radius: calc(var(--aui-radius-sm, 5px) + 2px); background: var(--ui-crsc-well); transition: background-color 140ms ease, color 140ms ease; }
.ui-crsc__file:hover { background: var(--ui-crsc-fill); color: var(--ui-crsc-ink); }
.ui-crsc__file:active { transform: scale(0.98); }
.ui-crsc__file > svg { flex: none; color: var(--ui-crsc-muted); }

/* ----- The preview window: over the stream, with the stream dimmed behind it ----- */
.ui-crsc__preview { position: absolute; inset: 0; z-index: 10; display: grid; place-items: center; padding: 24px 16px; background: var(--ui-crsc-scrim); animation: ui-crsc-fade 180ms ease both; }
.ui-crsc__window { display: grid; grid-template-rows: auto minmax(0, 1fr); width: min(100%, 560px); max-height: min(100%, 440px); overflow: hidden; border-radius: calc(var(--aui-radius-lg, 10px) + 4px); background: var(--ui-crsc-card); box-shadow: var(--aui-shadow-popover, var(--ui-crsc-pop)); animation: ui-crsc-pop 260ms var(--ui-crsc-ease) both; }
.ui-crsc__window-head { display: flex; align-items: center; gap: 10px; padding: 12px 12px 12px 14px; box-shadow: 0 0.5px 0 var(--ui-crsc-line); }
.ui-crsc__window-icon { display: grid; flex: none; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: var(--ui-crsc-well); color: var(--ui-crsc-muted); }
.ui-crsc__window-icon svg { width: 14px; height: 14px; }
.ui-crsc__window-title { display: grid; flex: 1; min-width: 0; }
.ui-crsc__window-name { display: -webkit-box; overflow: hidden; font-weight: 500; color: var(--ui-crsc-ink); overflow-wrap: anywhere; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.ui-crsc__window-meta { display: flex; align-items: center; gap: 5px; overflow: hidden; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-muted); white-space: pre; }
.ui-crsc__window-meta .ui-crsc__mark { transform: scale(0.8); margin: 0 -1px 0 -2px; }
.ui-crsc__preview-close { display: grid; flex: none; place-items: center; width: calc(28px * var(--ui-scale)); height: calc(28px * var(--ui-scale)); border-radius: calc(var(--aui-radius-sm, 5px) + 3px); color: var(--ui-crsc-muted); transition: background-color 140ms ease, color 140ms ease; }
.ui-crsc__preview-close:hover { background: var(--ui-crsc-fill); color: var(--ui-crsc-ink); }
.ui-crsc__preview-close svg { width: 16px; height: 16px; }
.ui-crsc__window-body { min-height: 0; overflow: auto; padding: 12px 14px 14px; outline: none; overscroll-behavior: contain; }
.ui-crsc__window-empty { margin: 0; padding: 20px 0; color: var(--ui-crsc-muted); text-align: center; }
.ui-crsc__doc { margin: 0; font: inherit; color: var(--ui-crsc-text); white-space: pre-wrap; overflow-wrap: anywhere; }
.ui-crsc__doc p { margin: 0; }
.ui-crsc__doc-h { margin-bottom: 4px !important; font-size: calc(14px * var(--ui-scale)); font-weight: 600; color: var(--ui-crsc-ink); }
.ui-crsc__doc[data-code] { font-family: var(--aui-font-mono, ui-monospace, "SF Mono", Menlo, monospace); font-size: calc(12px * var(--ui-scale)); line-height: calc(19px * var(--ui-scale)); }
.ui-crsc__sheet { min-width: 100%; border-collapse: collapse; font-size: calc(12.5px * var(--ui-scale)); font-variant-numeric: tabular-nums; }
.ui-crsc__sheet th { padding: 0 10px 6px 0; font-size: calc(11.5px * var(--ui-scale)); font-weight: 500; color: var(--ui-crsc-muted); text-align: left; white-space: nowrap; }
.ui-crsc__sheet td { padding: 7px 10px 7px 0; white-space: nowrap; color: var(--ui-crsc-text); box-shadow: inset 0 0.5px 0 var(--ui-crsc-line); }
.ui-crsc__sheet td:first-child { font-weight: 500; color: var(--ui-crsc-ink); }
.ui-crsc__tree { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; font-family: var(--aui-font-mono, ui-monospace, "SF Mono", Menlo, monospace); font-size: calc(12px * var(--ui-scale)); }
.ui-crsc__tree li { display: flex; align-items: center; gap: 8px; height: calc(26px * var(--ui-scale)); color: var(--ui-crsc-text); }
.ui-crsc__tree svg { flex: none; color: var(--ui-crsc-muted); }
.ui-crsc__file-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

/* A company in the text: its logo on a small white square, the name right after it */
.ui-crsc__co { display: inline-flex; align-items: baseline; gap: 4px; white-space: nowrap; }
.ui-crsc__co-logo { display: inline-grid; place-items: center; width: 16px; height: 16px; border-radius: 4px; background: var(--ui-crsc-card); box-shadow: var(--ui-crsc-shadow); align-self: center; transform: translateY(1px); }
.ui-crsc__co-logo > svg { width: 10px; height: 10px; }

/* The details: a card that opens under the picked message */
/* It floats over the messages below instead of pushing them down – the picked row lifts above its neighbours */
.ui-crsc__msg[data-selected] { position: relative; z-index: 4; }
.ui-crsc__more { position: absolute; top: calc(100% - 2px); left: 34px; z-index: 5; width: min(calc(100% - 42px), 560px); pointer-events: none; }
.ui-crsc__more[data-open] { pointer-events: auto; }
.ui-crsc__card { display: grid; gap: 10px; padding: 10px 12px 12px; border-radius: calc(var(--aui-radius-lg, 10px) + 2px); background: var(--ui-crsc-card); box-shadow: var(--aui-shadow-popover, var(--ui-crsc-pop)); cursor: default; scroll-margin-bottom: 28px; opacity: 0; transform: translateY(-4px) scale(0.98); transform-origin: 24px top; transition: opacity 180ms ease, transform 260ms var(--ui-crsc-ease); }
.ui-crsc__more[data-open] .ui-crsc__card { opacity: 1; transform: none; }
.ui-crsc__facts { display: flex; flex-wrap: wrap; gap: 6px 20px; margin: 0; }
.ui-crsc__facts > div { display: grid; gap: 0; }
.ui-crsc__facts dt { font-size: calc(10px * var(--ui-scale)); font-weight: 500; line-height: calc(16px * var(--ui-scale)); letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-crsc-muted); }
.ui-crsc__facts dd { margin: 0; font-size: calc(12.5px * var(--ui-scale)); font-weight: 500; line-height: calc(18px * var(--ui-scale)); color: var(--ui-crsc-ink); font-variant-numeric: tabular-nums; }
.ui-crsc__items { display: grid; gap: 2px; margin: 0; padding: 8px 0 0; list-style: none; border-top: 0.5px solid var(--aui-border, rgba(0, 0, 0, 0.06)); }
.ui-crsc__facts:only-child, .ui-crsc__items:first-child { border-top: 0; padding-top: 0; }
.ui-crsc__item { display: flex; align-items: center; gap: 8px; min-width: 0; height: calc(26px * var(--ui-scale)); }
.ui-crsc__tile { display: grid; flex: none; place-items: center; width: 20px; height: 20px; border-radius: 5px; background: var(--ui-crsc-card); box-shadow: var(--ui-crsc-shadow); }
.ui-crsc__tile > svg { width: 12px; height: 12px; }
.ui-crsc__tile-dot { width: 6px; height: 6px; border-radius: 2px; background: var(--ui-crsc-faint); }
.ui-crsc__item-label { flex: 0 1 auto; min-width: 0; overflow: hidden; font-size: calc(12.5px * var(--ui-scale)); color: var(--ui-crsc-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-crsc__item-detail { flex: 1 1 auto; min-width: 0; overflow: hidden; font-size: calc(12px * var(--ui-scale)); color: var(--ui-crsc-muted); white-space: nowrap; text-overflow: ellipsis; }

/* Being written: a lighter band runs through the gray word, as in Thinking State */
.ui-crsc__shimmer { position: relative; justify-self: start; overflow: hidden; color: var(--ui-crsc-muted); }
.ui-crsc__shimmer-glint { position: absolute; inset: 0; pointer-events: none; user-select: none; mask: linear-gradient(90deg, transparent 38%, black 50%, transparent 62%) center / 300% 100% no-repeat; animation: ui-crsc-sweep 1.6s linear infinite; }
.ui-crsc__shimmer-glint > span { display: block; white-space: inherit; color: var(--ui-crsc-shine); animation: ui-crsc-sweep-back 1.6s linear infinite; }

/* An agent starts another: one muted line */
.ui-crsc__system { display: flex; align-items: center; min-width: 0; height: calc(30px * var(--ui-scale)); margin: 0 -8px; padding: 0 8px 0 34px; border-radius: calc(var(--aui-radius-sm, 5px) + 3px); outline: none; cursor: pointer; transition: opacity 240ms ease; }
.ui-crsc__system-text { min-width: 0; overflow: hidden; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-faint); white-space: nowrap; text-overflow: ellipsis; }
.ui-crsc__system-name { color: var(--ui-crsc-muted); }

/* A question for you: a quiet Reply right next to its tag */
.ui-crsc__reply { flex: none; align-self: center; height: calc(18px * var(--ui-scale)); padding: 0 6px; border-radius: var(--aui-radius-sm, 5px); font-size: calc(11px * var(--ui-scale)); font-weight: 500; line-height: calc(18px * var(--ui-scale)); color: var(--ui-crsc-text); transition: background-color 140ms ease, color 140ms ease; }
.ui-crsc__reply:hover { background: var(--ui-crsc-fill); color: var(--ui-crsc-ink); }

/* ----- The composer: Chat Composer's white writing area, without its gray layer ----- */
.ui-crsc__composer { position: relative; padding-top: 6px; }
.ui-crsc__write { position: relative; display: grid; gap: 8px; padding: 12px 10px 10px; border-radius: calc(var(--aui-radius-lg, 10px) + 6px); background: var(--ui-crsc-card); box-shadow: var(--aui-shadow-card, var(--ui-crsc-shadow)); cursor: text; transition: box-shadow 200ms ease; }
.ui-crsc__field { display: block; width: 100%; min-height: calc(40px * var(--ui-scale)); max-height: 120px; margin: 0; padding: 0 4px; border: 0; background: transparent; font: inherit; color: var(--ui-crsc-strong); resize: none; outline: none; field-sizing: content; caret-color: var(--ui-crsc-accent); }
.ui-crsc__field::placeholder { color: var(--ui-crsc-faint); }
.ui-crsc__tools { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ui-crsc__at-btn { display: grid; flex: none; place-items: center; width: calc(28px * var(--ui-scale)); height: calc(28px * var(--ui-scale)); border-radius: 999px; font-size: calc(14px * var(--ui-scale)); font-weight: 500; color: var(--ui-crsc-muted); transition: background-color 160ms ease, color 160ms ease; }
.ui-crsc__at-btn:hover { background: var(--ui-crsc-fill); color: var(--ui-crsc-ink); }
.ui-crsc__for { display: flex; flex: 1; align-items: center; gap: 4px 8px; min-width: 0; overflow: hidden; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-muted); white-space: nowrap; }
.ui-crsc__for-who { display: inline-flex; align-items: center; gap: 5px; color: var(--ui-crsc-text); }
.ui-crsc__for-who .ui-crsc__mark { transform: scale(0.8); margin: 0 -2px; }
.ui-crsc__send { display: grid; flex: none; place-items: center; width: calc(28px * var(--ui-scale)); height: calc(28px * var(--ui-scale)); margin-left: auto; border-radius: 999px; background: var(--ui-crsc-solid); color: var(--ui-crsc-on-solid); transition: background-color 200ms ease, transform 160ms var(--ui-crsc-ease); }
.ui-crsc__send svg { width: 16px; height: 16px; }
.ui-crsc__send:disabled { background: var(--ui-crsc-fill); color: var(--ui-crsc-faint); cursor: default; }
.ui-crsc__send:not(:disabled):active { transform: scale(0.94); }
.ui-crsc__quote--draft { margin: 0; }
.ui-crsc__unreply { display: grid; place-items: center; width: calc(18px * var(--ui-scale)); height: calc(18px * var(--ui-scale)); margin-left: auto; border-radius: var(--aui-radius-sm, 5px); font-size: calc(14px * var(--ui-scale)); line-height: 1; color: var(--ui-crsc-muted); }
.ui-crsc__unreply:hover { background: var(--ui-crsc-fill); color: var(--ui-crsc-ink); }
/* The agents to name, in a small card right above the field */
.ui-crsc__menu { position: absolute; bottom: calc(100% - 2px); left: 8px; z-index: 6; display: grid; gap: 1px; min-width: calc(220px * var(--ui-scale)); margin: 0; padding: 4px; list-style: none; border-radius: var(--aui-radius-lg, 10px); background: var(--ui-crsc-card); box-shadow: var(--aui-shadow-popover, var(--ui-crsc-pop)); animation: ui-crsc-fade 160ms ease both; }
.ui-crsc__option { display: flex; align-items: center; gap: 8px; height: calc(30px * var(--ui-scale)); padding: 0 8px; border-radius: calc(var(--aui-radius-sm, 5px) + 1px); font-size: calc(12.5px * var(--ui-scale)); color: var(--ui-crsc-ink); cursor: pointer; }
.ui-crsc__option[aria-selected="true"] { background: var(--ui-crsc-fill); }
.ui-crsc__option-model { margin-left: auto; font-size: calc(11.5px * var(--ui-scale)); color: var(--ui-crsc-faint); }

/* A new message comes up softly, like a step in Thinking State */
.ui-crsc :is(.ui-crsc__msg, .ui-crsc__system)[data-fresh] { animation: ui-crsc-in 420ms var(--ui-crsc-ease) backwards; }

.ui-crsc__empty { padding: 20px 0; font-size: calc(12px * var(--ui-scale)); line-height: calc(16px * var(--ui-scale)); color: var(--ui-crsc-muted); }
/* Scrolled up while new messages came in: a small way down to them */
.ui-crsc__new { position: absolute; bottom: 8px; left: 50%; z-index: 3; height: calc(26px * var(--ui-scale)); padding: 0 10px; border-radius: 13px; background: var(--ui-crsc-card); box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 6px 16px -6px rgba(0, 0, 0, 0.2); font-size: calc(12px * var(--ui-scale)); font-weight: 500; color: var(--ui-crsc-ink); transform: translateX(-50%); animation: ui-crsc-fade 260ms ease both; }

/* ----- Narrow ----- */
@container (max-width: 480px) {
  .ui-crsc__at { padding-left: 8px; }
  .ui-crsc__body { max-width: 100%; }
}
/* Touch: bigger targets for the tabs, the chips, Reply and the composer's buttons */
@media (pointer: coarse) {
  .ui-crsc__tab { height: calc(34px * var(--ui-scale)); }
  .ui-crsc__file { height: calc(30px * var(--ui-scale)); padding-inline: 10px 11px; }
  .ui-crsc__reply { position: relative; }
  .ui-crsc__reply::after { content: ""; position: absolute; inset: -8px -4px; }
  .ui-crsc :is(.ui-crsc__at-btn, .ui-crsc__send, .ui-crsc__preview-close) { width: calc(34px * var(--ui-scale)); height: calc(34px * var(--ui-scale)); }
  .ui-crsc__option { height: calc(40px * var(--ui-scale)); }
}

@keyframes ui-crsc-in { from { opacity: 0; transform: translateY(6px); filter: blur(3px); } to { opacity: 1; transform: none; filter: none; } }
@keyframes ui-crsc-fade { from { opacity: 0; } }
@keyframes ui-crsc-pop { from { opacity: 0; transform: translateY(6px) scale(0.98); } }
@keyframes ui-crsc-flash { 0%, 100% { box-shadow: var(--aui-shadow-card, var(--ui-crsc-shadow)); } 20%, 60% { box-shadow: 0 0 0 2px var(--ui-crsc-focus); } }
@keyframes ui-crsc-pixel { 0%, 100% { opacity: 1; } 50% { opacity: 0.2; } }
@keyframes ui-crsc-sweep { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
@keyframes ui-crsc-sweep-back { from { transform: translateX(100%); } to { transform: translateX(-100%); } }
@keyframes ui-crsc-pulse { 50% { opacity: 0.35; } }

@media (prefers-reduced-motion: reduce) {
  .ui-crsc *, .ui-crsc *::before, .ui-crsc *::after { animation: none !important; transition: none !important; }
  .ui-crsc__shimmer-glint { display: none; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-crsc {
  --ui-crsc-card: var(--aui-surface, #1c1c1f);
  --ui-crsc-strong: var(--aui-ink, #ffffff);
  --ui-crsc-ink: var(--aui-ink, rgba(255, 255, 255, 0.9));
  --ui-crsc-text: var(--aui-muted, rgba(255, 255, 255, 0.62));
  --ui-crsc-muted: var(--aui-muted, rgba(255, 255, 255, 0.45));
  --ui-crsc-faint: var(--aui-placeholder, rgba(255, 255, 255, 0.28));
  --ui-crsc-pixel: rgba(255, 255, 255, 0.35);
  --ui-crsc-fill: var(--aui-subtle, rgba(255, 255, 255, 0.07));
  --ui-crsc-well: rgba(255, 255, 255, 0.05);
  --ui-crsc-you: rgba(255, 255, 255, 0.05);
  --ui-crsc-you-line: var(--aui-border, rgba(255, 255, 255, 0.09));
  --ui-crsc-line: var(--aui-border, rgba(255, 255, 255, 0.09));
  --ui-crsc-scrim: rgba(18, 18, 20, 0.7);
  --ui-crsc-accent: var(--aui-blue, #4fb0fe);
  --ui-crsc-shadow: 0 0 0 0.5px var(--aui-border, rgba(255, 255, 255, 0.1)), 0 1px 2px 0 rgba(0, 0, 0, 0.4);
  --ui-crsc-shadow-hover: 0 0 0 0.5px var(--aui-border-strong, rgba(255, 255, 255, 0.16)), 0 2px 6px -2px rgba(0, 0, 0, 0.5);
  --ui-crsc-pop: 0 0 0 0.5px var(--aui-border, rgba(255, 255, 255, 0.12)), 0 12px 28px -10px rgba(0, 0, 0, 0.6);
  --ui-crsc-shine: rgba(255, 255, 255, 0.95);
  --ui-crsc-solid: var(--aui-primary, rgba(255, 255, 255, 0.92));
  --ui-crsc-on-solid: var(--aui-on-primary, #141416);
  --ui-crsc-wait-bg: #fb6a0025;
  --ui-crsc-wait-fg: var(--aui-warning, #ffb35c);
  --ui-crsc-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
}
`;
