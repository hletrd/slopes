"use client";

import React, { useEffect, useRef } from "react";
import { useI18n } from "@/lib/i18n";
import type { Resort } from "@/lib/types";

// Mirrors the home card in main.js and reuses the site's own weather map (/weather-map.mjs) and its data.
interface WeatherMapView {
  destroy(): void;
}

export function WeatherMapCard({ resorts }: { resorts: Resort[] }) {
  const { t, language, getResortName } = useI18n();
  const holder = useRef<HTMLDivElement>(null);
  const latest = useRef({ t, getResortName, resorts });
  latest.current = { t, getResortName, resorts };

  useEffect(() => {
    if (!holder.current || !("DecompressionStream" in window) || !resorts.length) return;
    // The map owns a child element React never renders into, so neither side removes the other's nodes.
    const mount = document.createElement("div");
    holder.current.appendChild(mount);
    let view: WeatherMapView | null = null;
    let cancelled = false;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      const module = "/weather-map.mjs";
      import(/* @vite-ignore */ module)
        .then(({ mountWeatherMap }) => {
          if (cancelled) return;
          const { t: translate, getResortName: name } = latest.current;
          view = mountWeatherMap(mount, {
            t: translate,
            lang: language,
            resorts: latest.current.resorts,
            resortName: (resort: Resort) => name(resort.id, resort.name),
            compact: true,
            dataUrl: "/weather-map-data/",
            baseUrl: "/weather-map-base.json",
            onOpen: (layer: string) => { window.location.href = `/weather-map.html?layer=${layer}`; },
          });
        })
        .catch((error: unknown) => console.warn("Weather map failed:", error));
    }, { rootMargin: "300px" });
    observer.observe(holder.current);
    return () => {
      cancelled = true;
      observer.disconnect();
      view?.destroy();
      mount.remove();
    };
  }, [language, resorts.length]);

  return (
    <section className="all-resorts-weather weather-map-card">
      <h3 className="weather-map-card-title">
        <span>{t("weatherMap.title")}</span>
        <a href="/weather-map.html">{t("weatherMap.expand")}</a>
      </h3>
      <div ref={holder} />
    </section>
  );
}
