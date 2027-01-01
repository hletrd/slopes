"use client";

import { useEffect, useRef } from "react";
import { useI18n } from "@/lib/i18n";
import type { WeatherLocation } from "@/lib/types";
import { weatherOutageSince, weatherTimeParts } from "../../weather-data.mjs";

// Shown above every view while KMA is down; it goes away by itself when the observations are fresh again.
export function WeatherNotice({ weatherData }: { weatherData: WeatherLocation[] }) {
  const { t } = useI18n();
  const ref = useRef<HTMLParagraphElement>(null);
  const since = weatherOutageSince(weatherData);
  const visible = since !== null;

  // main.css places the info button below the notice by this offset.
  useEffect(() => {
    const notice = ref.current;
    if (!visible || !notice) return;
    const root = document.documentElement;
    const observer = new ResizeObserver(() => {
      const margin = parseFloat(getComputedStyle(notice).marginBottom) || 0;
      root.style.setProperty("--notice-offset", `${notice.offsetHeight + margin}px`);
    });
    observer.observe(notice);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--notice-offset");
    };
  }, [visible]);

  if (!since) return null;
  return (
    <p ref={ref} className="site-notice" role="status"
      dangerouslySetInnerHTML={{ __html: t("weather.outageNotice", weatherTimeParts(since)) }} />
  );
}
