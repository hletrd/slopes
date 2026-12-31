"use client";

import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { ResortSlopeStatus } from "@/lib/types";
import { useResortBookmarks } from "@/hooks/useResortBookmarks";

// Mirrors renderSlopeMapCard in main.js and reuses the site's own viewer (/slope-map.mjs) and data (/maps/).
interface MapView {
  update(status?: ResortSlopeStatus): Promise<void>;
  setDark(dark: boolean): Promise<void>;
  destroy(): void;
}
interface MapIndex {
  index: Record<string, unknown>;
  aliases: Record<string, Record<string, unknown>>;
}

const OPEN_KEY = "slopeMapOpen";
let indexPromise: Promise<MapIndex> | null = null;

function loadIndex(): Promise<MapIndex> {
  indexPromise ??= Promise.all([
    fetch("/maps/index.json").then((response) => (response.ok ? response.json() : {})),
    fetch("/maps/aliases.json").then((response) => (response.ok ? response.json() : {})).catch(() => ({})),
  ]).then(([index, aliases]) => ({ index, aliases })).catch(() => ({ index: {}, aliases: {} }));
  return indexPromise;
}

export function SlopeMap({ resortId, resortName, status, darkMode }: { resortId: string; resortName: string; status?: ResortSlopeStatus; darkMode: boolean }) {
  const { t, language } = useI18n();
  const { bookmarks, toggle } = useResortBookmarks();
  const bookmarked = bookmarks.includes(resortId);
  const [maps, setMaps] = useState<MapIndex | null>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const view = useRef<MapView | null>(null);
  const latest = useRef({ status, darkMode });
  latest.current = { status, darkMode };

  useEffect(() => {
    void loadIndex().then(setMaps);
    try { setOpen(localStorage.getItem(OPEN_KEY) === "1"); } catch { /* Storage can be unavailable. */ }
  }, []);

  const available = Boolean(maps?.index[resortId]);
  useEffect(() => {
    if (!open || !available || !holder.current) return;
    // The viewer owns a child element React never renders into, so neither side removes the other's nodes.
    const mount = document.createElement("div");
    mount.className = "slope-map-mount";
    holder.current.appendChild(mount);
    const controller = new AbortController();
    setFailed(false);
    setLoading(true);
    const viewer = "/slope-map.mjs";
    import(/* @vite-ignore */ viewer)
      .then(({ mountSlopeMap }) => mountSlopeMap(mount, {
        id: resortId,
        title: resortName,
        status: latest.current.status,
        aliases: maps?.aliases[resortId] ?? {},
        language,
        dark: latest.current.darkMode,
        base: "/",
        signal: controller.signal,
        standaloneUrl: `/slope-map.html?resort=${resortId}`,
        text: {
          easy: t("slopeMap.easy"), intermediate: t("slopeMap.intermediate"), advanced: t("slopeMap.advanced"),
          expert: t("slopeMap.expert"), open: t("slopeMap.open"), grooming: t("slopeMap.grooming"),
          closed: t("slopeMap.closed"), retired: t("slopeMap.retired"), unopened: t("slopeMap.unopened"), unnamed: t("slopeMap.unnamed"), unnamedLift: t("slopeMap.unnamedLift"),
          fullscreen: t("slopeMap.fullscreen"), resetView: t("slopeMap.resetView"), preview: t("slopeMap.preview"), minimap: t("slopeMap.minimap"), standalone: t("slopeMap.standalone"), credits: t("slopeMap.credits"),
          locate: t("slopeMap.locate"), locationAway: t("slopeMap.locationAway"), locationDenied: t("slopeMap.locationDenied"),
          locationFailed: t("slopeMap.locationFailed"), bookmark: t("slopeMap.bookmark"), capture: t("buttons.capture"),
          captureHint: t("messages.captureHint"), captureError: t("errors.captureError"), savePhoto: t("buttons.savePhoto"), close: t("buttons.close"),
          length: t("slopeMap.length"), drop: t("slopeMap.drop"), elevation: t("slopeMap.elevation"), grade: t("slopeMap.grade"),
          maxGrade: t("slopeMap.maxGrade"), width: t("slopeMap.width"), seats: t("slopeMap.seats"), seatsValue: t("slopeMap.seatsValue"),
          speed: t("slopeMap.speed"), capacity: t("slopeMap.capacity"), capacityValue: t("slopeMap.capacityValue"),
          grip: t("slopeMap.grip"), detachable: t("slopeMap.detachable"), fixedGrip: t("slopeMap.fixedGrip"),
          maker: t("slopeMap.maker"), year: t("slopeMap.year"), loading: t("slopeMap.loading"),
          sessions: {
            dawn: t("slopeStatus.sessions.dawn"), day: t("slopeStatus.sessions.day"),
            night: t("slopeStatus.sessions.night"), late: t("slopeStatus.sessions.late"),
          },
          liftTypes: {
            chair_lift: t("slopeMap.liftTypes.chair_lift"), gondola: t("slopeMap.liftTypes.gondola"),
            cable_car: t("slopeMap.liftTypes.cable_car"), drag_lift: t("slopeMap.liftTypes.drag_lift"),
            "t-bar": t("slopeMap.liftTypes.t-bar"), magic_carpet: t("slopeMap.liftTypes.magic_carpet"),
            mixed_lift: t("slopeMap.liftTypes.mixed_lift"),
          },
        },
      }))
      .then((mounted: MapView | null) => {
        if (controller.signal.aborted) return;
        view.current = mounted;
        setLoading(false);
        // Status or theme may have changed while the map loaded; both calls do nothing when they did not.
        void mounted?.update(latest.current.status);
        void mounted?.setDark(latest.current.darkMode);
      })
      .catch((error: unknown) => {
        console.warn("Slope map failed:", error);
        if (!controller.signal.aborted) { setFailed(true); setLoading(false); }
      });
    return () => {
      controller.abort();
      view.current?.destroy();
      view.current = null;
      mount.remove();
    };
    // The viewer is rebuilt only for a new resort or language; status and theme update it in place.
  }, [open, available, resortId, language]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void view.current?.update(status); }, [status]);
  useEffect(() => { void view.current?.setDark(darkMode); }, [darkMode]);

  if (!available) return null;
  return (
    <details
      className="slope-map-card"
      open={open}
      onToggle={(event) => {
        const next = (event.currentTarget as HTMLDetailsElement).open;
        setOpen(next);
        try { localStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch { /* Storage can be unavailable. */ }
      }}
    >
      <summary className="slope-map-summary">
        <span className="slope-map-title">{t("slopeMap.title")}</span>
        <span className="slope-status-meta">{t("slopeMap.subtitle")}</span>
        <button
          type="button"
          className="slope-map-bookmark"
          title={t("slopeMap.bookmark")}
          aria-label={t("slopeMap.bookmark")}
          aria-pressed={bookmarked}
          onClick={(event) => {
            event.preventDefault(); // The button sits in the card's summary, which would open the card.
            toggle(resortId);
          }}
        >
          <i className={`bi bi-bookmark${bookmarked ? "-fill" : ""}`} aria-hidden="true" />
        </button>
      </summary>
      <div className="slope-map">
        {open && (failed || loading) && <div className="slope-map-message">{failed ? t("slopeMap.failed") : t("slopeMap.loading")}</div>}
        <div ref={holder} />
      </div>
    </details>
  );
}
