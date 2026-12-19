"use client";

import React, { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { ResortSlopeHours, ResortSlopeStatus, SlopeStatusItem } from "@/lib/types";
import {
  SLOPE_SESSIONS,
  currentOperatingPhase,
  formatStatusTime,
  isStatusVisible,
  itemDisplayName,
  levelClass,
  scheduleSlots,
  sortStatusItems,
} from "../../slope-status.mjs";

const OPEN_KEY = "slopeStatusOpen";

function StatusList({
  items,
  kind,
  hours,
  inGrooming,
}: {
  items: SlopeStatusItem[];
  kind: string;
  hours?: ResortSlopeHours;
  inGrooming: boolean;
}) {
  const { t } = useI18n();
  return (
    <ul className={`slope-status-list slope-status-${kind}`}>
      {sortStatusItems(items).map(({ item, index }) => {
        const sessions = SLOPE_SESSIONS.filter((key) => item.sessions?.[key]);
        const isGrooming = Boolean(item.grooming || (inGrooming && item.open));
        const rowClass = isGrooming ? "is-grooming" : item.open ? "is-open" : "is-closed";
        return (
          <li key={`${index}-${item.name}`} className={rowClass}>
            <span className="slope-status-dot" />
            <span className="slope-status-name">{itemDisplayName(item)}</span>
            {item.level && <span className={`slope-level slope-level-${levelClass(item.level)}`}>{item.level}</span>}
            {isGrooming && <span className="slope-status-grooming">{t("slopeStatus.groomingNow")}</span>}
            {sessions.length > 0 && (
              <span className="slope-status-sessions">
                {sessions.map((key) => {
                  const label = t(`slopeStatus.sessions.${key}`);
                  const range = hours?.[key];
                  return range ? `${label} ${range}` : label;
                }).join(", ")}
              </span>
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
  if (!isStatusVisible(status)) return null;
  const slopes = status!.slopes!;
  const lifts = status!.lifts ?? [];
  const openSlopes = slopes.filter((slope) => slope.open).length;
  const time = formatStatusTime(status!.updatedAt);
  const meta = status!.scheduled ? t("slopeStatus.scheduled") : time ? t("slopeStatus.asOf", { time }) : "";
  const phase = currentOperatingPhase(status);
  const slots = scheduleSlots(status);
  const inGrooming = phase?.kind === "grooming";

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
        {phase && (
          <span className={phase.kind === "grooming" ? "slope-status-phase is-grooming" : "slope-status-phase is-open"}>
            {phase.kind === "grooming" ? t("slopeStatus.groomingNow") : t(`slopeStatus.sessions.${phase.slot}`)} {phase.range}
          </span>
        )}
        {meta && <span className="slope-status-meta">{meta}</span>}
        {status!.ok === false && <span className="slope-status-stale">{t("slopeStatus.stale")}</span>}
      </summary>
      <div className="slope-status-body">
        {slots.length > 0 && (
          <div className="slope-status-hours" aria-label={t("slopeStatus.hours")}>
            {slots.map((slot) => (
              <span
                key={slot.key}
                className={`slope-hours-chip${slot.grooming ? " is-grooming" : ""}${slot.active ? " is-active" : ""}${!slot.hasOpen ? " is-closed" : ""}`}
              >
                <span className="slope-hours-label">{t(`slopeStatus.sessions.${slot.key}`)}</span>
                <span className="slope-hours-range">{slot.range}</span>
              </span>
            ))}
          </div>
        )}
        <h4 className="slope-status-heading">{t("slopeStatus.slopes")}</h4>
        <StatusList items={slopes} kind="slopes" hours={status!.hours} inGrooming={inGrooming} />
        {lifts.length > 0 && (
          <>
            <h4 className="slope-status-heading">{t("slopeStatus.lifts")}</h4>
            <StatusList items={lifts} kind="lifts" hours={status!.hours} inGrooming={inGrooming} />
          </>
        )}
        {status!.note && <p className="slope-status-notice">{status!.note}</p>}
        {officialUrl && (
          <a className="slope-status-source" href={officialUrl} target="_blank" rel="noopener noreferrer">
            {t("slopeStatus.official")}
          </a>
        )}
        <p className="slope-status-disclaimer">{t("slopeStatus.disclaimer")}</p>
      </div>
    </details>
  );
}
