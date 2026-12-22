// affectUI Pro - licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client";

import { useLayoutEffect, useState, type RefObject } from "react";
import type { PickerLabels, PickerModel } from "./model-picker";

/* Kettu: the strength bars the model list and More models share, and how More models makes room for them */

export const STRENGTHS = [
  { key: "speed", label: "Speed" },
  { key: "quality", label: "Quality" },
  { key: "cost", label: "Cost" },
] as const;

const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : 0);

export const isRated = (m: PickerModel) => m.speed !== undefined || m.quality !== undefined || m.cost !== undefined;

/** A row's strengths in words, for its accessible name; empty for a model without any */
export const strengthsText = (m: PickerModel, labels: PickerLabels) =>
  isRated(m) ? `. ${STRENGTHS.map((s) => `${labels[s.key]} ${clamp(m[s.key] ?? 0)}/5`).join(", ")}` : "";

export function StrengthColumns({ labels, className = "" }: { labels: PickerLabels; className?: string }) {
  return (
    <span className={`ui-mdpc__cols ${className}`}>
      {STRENGTHS.map((s) => (
        <span key={s.key}>{labels[s.key]}</span>
      ))}
    </span>
  );
}

export function StrengthBars({ model: m }: { model: PickerModel }) {
  return (
    <span className="ui-mdpc__bars" aria-hidden="true">
      {STRENGTHS.map((s, c) => {
        const level = clamp(m[s.key] ?? 0);
        return (
          <span key={s.key} className="ui-mdpc__meter" style={{ ["--c" as string]: c }}>
            {[0, 1, 2, 3, 4].map((k) => (
              <span key={k} className="ui-mdpc__seg" data-on={k < level ? "" : undefined} style={{ ["--s" as string]: k }} />
            ))}
          </span>
        );
      })}
    </span>
  );
}

/** The widths the More models card needs: each rated row's with its bars, its longest row's without, and its least one. */
export type FlyWidths = { ratedWidths: number[]; plainWidth: number; minWidth: number };

/** Measures every model once per opening, so the card keeps its width while a search narrows the list. */
export function useFlyWidths(
  flyRef: RefObject<HTMLElement | null>,
  listRef: RefObject<HTMLElement | null>,
  open: boolean,
  models: string,
): FlyWidths | null {
  const [widths, setWidths] = useState<FlyWidths | null>(null);
  useLayoutEffect(() => {
    const fly = flyRef.current;
    const list = listRef.current;
    if (!open || !fly || !list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>(".ui-mdpc__fly-row"));
    const shown = fly.hasAttribute("data-rated");
    const top = list.scrollTop;
    const around = fly.offsetWidth - list.clientWidth;
    list.style.width = "max-content";
    list.style.justifyItems = "start";
    const need = (rated: boolean) => {
      fly.toggleAttribute("data-rated", rated);
      return rows.map((row) => Math.ceil(row.getBoundingClientRect().width / scale) + around);
    };
    const scale = fly.offsetWidth > 0 ? fly.getBoundingClientRect().width / fly.offsetWidth : 1;
    const plain = need(false);
    const withBars = need(true);
    const minWidth = Number.parseFloat(getComputedStyle(fly).minWidth) || 0;
    fly.toggleAttribute("data-rated", shown);
    list.style.width = "";
    list.style.justifyItems = "";
    list.scrollTop = top;
    setWidths({
      ratedWidths: withBars.filter((_, i) => rows[i]?.querySelector(".ui-mdpc__bars")),
      plainWidth: Math.max(0, ...plain),
      minWidth,
    });
  }, [flyRef, listRef, open, models]);
  return open ? widths : null;
}
