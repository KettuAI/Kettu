// affectUI - licensed under https://www.affectui.com/license, not under this project's open-source license.
"use client";

import type { CSSProperties, ReactNode } from "react";

/*
 * Shimmer Loader – loading states with a soft light sweep, in a single self-contained file.
 * Skeleton draws placeholder blocks; the highlight is pinned to the viewport (background-attachment: fixed),
 * so every skeleton on the page shares one sweep that travels across them together. ShimmerText runs a
 * highlight band through the letters of a label, like an AI "Thinking…" state. The styles are injected below.
 */

export type SkeletonProps = {
  /** Width – a number is px, a string any CSS length; defaults to 100% */
  width?: number | string;
  /** Height – a number is px, a string any CSS length; defaults to 12px */
  height?: number | string;
  /** Corner radius; defaults to 6px */
  radius?: number | string;
  /** Round shape, e.g. for avatars – uses width for both sides */
  circle?: boolean;
  className?: string;
  style?: CSSProperties;
};

export type ShimmerTextProps = {
  children: ReactNode;
  /** Seconds for one pass of the highlight */
  duration?: number;
  className?: string;
};

const len = (v: number | string | undefined) => (typeof v === "number" ? `${v}px` : v);

const Style = () => (
  <style href="ui-shimmer-loader" precedence="default">
    {css}
  </style>
);

export function Skeleton({ width, height, radius, circle, className, style }: SkeletonProps) {
  const w = len(width);
  return (
    <>
      <Style />
      <span
        className={["ui-shm", className].filter(Boolean).join(" ")}
        aria-hidden="true"
        style={{
          flexShrink: circle || typeof width === "number" ? 0 : undefined,
          width: w,
          height: circle ? (w ?? len(height)) : len(height),
          borderRadius: circle ? "50%" : len(radius),
          ...style,
        }}
      />
    </>
  );
}

export function ShimmerText({ children, duration = 2, className }: ShimmerTextProps) {
  const text = typeof children === "string" ? children : null;
  return (
    <>
      <Style />
      <span
        className={["ui-shm-text", className].filter(Boolean).join(" ")}
        style={{ "--ui-shm-text-dur": `${duration}s` } as CSSProperties}
      >
        {children}
        {text !== null ? (
          <span className="ui-shm-text__glint" aria-hidden="true" data-text={text} />
        ) : (
          <span className="ui-shm-text__glint" aria-hidden="true">
            <span>{children}</span>
          </span>
        )}
      </span>
    </>
  );
}

/* ---------- Styles ---------- */

const css = /* css */ `
.ui-shm,
.ui-shm-text {
  --ui-shm-base: #ececec;
  --ui-shm-glow: rgba(255, 255, 255, 0.9);
  --ui-shm-text: #a3a3a3;
  --ui-shm-text-glow: #ffffff;
  --ui-shm-dur: 2.2s;
}

/* Skeleton: transform-only sheen sweep so placeholder blocks stay on the compositor thread */
.ui-shm {
  position: relative;
  display: block;
  overflow: hidden;
  /* Fixed sizes keep their size in a row; a % width shrinks to the room that's left */
  flex: 0 1 auto;
  min-width: 0;
  width: 100%;
  height: 12px;
  max-width: 100%;
  border-radius: 6px;
  background-color: var(--ui-shm-base);
}
.ui-shm::after {
  content: "";
  position: absolute;
  inset: 0;
  background-image: linear-gradient(
    100deg,
    transparent 0%,
    transparent 30%,
    var(--ui-shm-glow) 50%,
    transparent 70%,
    transparent 100%
  );
  animation: ui-shm-sweep var(--ui-shm-dur) linear infinite;
  pointer-events: none;
}
@keyframes ui-shm-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(100%); }
}

/* Text: transform-only masked sweep through the letters so it stays on the compositor thread */
.ui-shm-text {
  position: relative;
  display: inline-block;
  color: var(--ui-shm-text);
}
.ui-shm-text__glint {
  position: absolute;
  inset: 0;
  pointer-events: none;
  user-select: none;
  mask: linear-gradient(90deg, transparent 40%, black 50%, transparent 60%) center / 300% 100% no-repeat;
  animation: ui-shm-text var(--ui-shm-text-dur, 2s) linear infinite;
}
.ui-shm-text__glint[data-text]::after {
  content: attr(data-text);
  content: attr(data-text) / "";
  display: block;
  white-space: inherit;
  color: var(--ui-shm-text-glow);
  animation: ui-shm-text-back var(--ui-shm-text-dur, 2s) linear infinite;
}
.ui-shm-text__glint > span {
  display: block;
  white-space: inherit;
  color: var(--ui-shm-text-glow);
  animation: ui-shm-text-back var(--ui-shm-text-dur, 2s) linear infinite;
}
@keyframes ui-shm-text {
  from { transform: translateX(-100%); }
  to { transform: translateX(100%); }
}
@keyframes ui-shm-text-back {
  from { transform: translateX(100%); }
  to { transform: translateX(-100%); }
}

@media (prefers-reduced-motion: reduce) {
  .ui-shm::after,
  .ui-shm-text__glint {
    display: none;
  }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-shm,
:where(.dark, [data-theme="dark"]) .ui-shm-text {
  --ui-shm-base: #2f2f33;
  --ui-shm-glow: rgba(255, 255, 255, 0.08);
  --ui-shm-text: #6e6e73;
  --ui-shm-text-glow: #f5f5f5;
}
`;
