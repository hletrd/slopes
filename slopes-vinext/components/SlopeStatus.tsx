"use client";

import React, { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { ResortSlopeStatus, SlopeStatusItem } from "@/lib/types";

// Mirrors renderSlopeStatus in main.js: a one-line summary that expands to the slope and lift lists.
const SESSIONS = ["dawn", "day", "night", "late"] as const;
const LEVEL_CLASSES: [RegExp, string][] = [
  [/익스트림|파크|park/i, "park"], [/최상/, "expert"], [/중상/, "advanced"], [/상급/, "advanced"],
  [/초중|초\/중/, "novice"], [/중급/, "intermediate"], [/초/, "beginner"],
];
const OPEN_KEY = "slopeStatusOpen";
const MAX_AGE = 3 * 60 * 60 * 1000;

function levelClass(level: string) {
  return LEVEL_CLASSES.find(([pattern]) => pattern.test(level))?.[1] ?? "other";
}

function formatTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const dayOf = (d: Date) => new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric" }).format(d);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  const time = `${parts.hour}:${parts.minute}`;
  return dayOf(date) === dayOf(new Date()) ? time : `${parts.month}/${parts.day} ${time}`;
}

function StatusList({ items, kind }: { items: SlopeStatusItem[]; kind: string }) {
  const { t } = useI18n();
  const sorted = items.map((item, index) => ({ item, index }))
    .sort((a, b) => Number(b.item.open) - Number(a.item.open) || a.index - b.index);
  return (
    <ul className={`slope-status-list slope-status-${kind}`}>
      {sorted.map(({ item, index }) => {
        const sessions = SESSIONS.filter((key) => item.sessions?.[key]);
        const name = item.group && !item.name.includes(item.group) ? `${item.group} ${item.name}` : item.name;
        return (
          <li key={`${index}-${item.name}`} className={item.open ? "is-open" : "is-closed"}>
            <span className="slope-status-dot" />
            <span className="slope-status-name">{name}</span>
            {item.level && <span className={`slope-level slope-level-${levelClass(item.level)}`}>{item.level}</span>}
            {sessions.length > 0 && (
              <span className="slope-status-sessions">{sessions.map((key) => t(`slopeStatus.sessions.${key}`)).join(" · ")}</span>
            )}
            {item.note && <span className="slope-status-note">{item.note}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export function SlopeStatus({ status, officialUrl }: { status?: ResortSlopeStatus; officialUrl?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    try { setOpen(localStorage.getItem(OPEN_KEY) === "1"); } catch { /* Storage can be unavailable. */ }
  }, []);
  const slopes = status?.slopes ?? [];
  if (!status || slopes.length === 0) return null;
  // A site that keeps failing would otherwise go on showing its last open slopes overnight.
  if (status.ok === false && !(Date.now() - new Date(status.updatedAt ?? "").getTime() < MAX_AGE)) return null;
  const lifts = status.lifts ?? [];
  const openSlopes = slopes.filter((slope) => slope.open).length;
  const time = formatTime(status.updatedAt);
  const meta = status.scheduled ? t("slopeStatus.scheduled") : time ? t("slopeStatus.asOf", { time }) : "";

  return (
    <details
      className="slope-status"
      open={open}
      onToggle={(event) => {
        const next = (event.currentTarget as HTMLDetailsElement).open;
        setOpen(next);
        try { localStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch { /* Storage can be unavailable. */ }
      }}
    >
      <summary className="slope-status-summary">
        <span className="slope-status-count">
          <strong className={openSlopes ? "has-open" : ""}>{openSlopes}</strong>
          {t("slopeStatus.slopesOpen", { total: slopes.length })}
        </span>
        {lifts.length > 0 && (
          <span className="slope-status-meta">
            {t("slopeStatus.liftsOpen", { open: lifts.filter((lift) => lift.open).length, total: lifts.length })}
          </span>
        )}
        {meta && <span className="slope-status-meta">{meta}</span>}
        {status.ok === false && <span className="slope-status-stale">{t("slopeStatus.stale")}</span>}
      </summary>
      <div className="slope-status-body">
        <h4 className="slope-status-heading">{t("slopeStatus.slopes")}</h4>
        <StatusList items={slopes} kind="slopes" />
        {lifts.length > 0 && (
          <>
            <h4 className="slope-status-heading">{t("slopeStatus.lifts")}</h4>
            <StatusList items={lifts} kind="lifts" />
          </>
        )}
        {status.note && <p className="slope-status-notice">{status.note}</p>}
        {officialUrl && (
          <a className="slope-status-source" href={officialUrl} target="_blank" rel="noopener noreferrer">
            {t("slopeStatus.official")}
          </a>
        )}
      </div>
    </details>
  );
}
