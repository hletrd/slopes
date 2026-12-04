"use client";

import { useCallback, useEffect, useState } from "react";
import type { AppSettings } from "@/lib/types";

const STORAGE_KEY = "webcamSettings";

// Shared with main.js, which reads and writes the same key.
const SETTINGS_VERSION = 2;

function getDefaultSettings(): AppSettings {
  return {
    autoplay: true,
    darkMode: true,
    settingsVersion: SETTINGS_VERSION,
  };
}

function isValidSettings(val: unknown): val is Partial<AppSettings> {
  if (typeof val !== "object" || val === null) return false;
  const obj = val as Record<string, unknown>;
  if ("autoplay" in obj && typeof obj.autoplay !== "boolean") return false;
  if ("darkMode" in obj && typeof obj.darkMode !== "boolean") return false;
  return true;
}

function loadSettings(): AppSettings {
  const defaults = getDefaultSettings();
  if (typeof window === "undefined") return defaults;

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!isValidSettings(parsed)) return defaults;
    // Mobile autoplay defaulted to off before version 2, and any setting change saved that default.
    const isMobile = window.innerWidth <= 768;
    if (parsed.settingsVersion !== SETTINGS_VERSION && isMobile) parsed.autoplay = true;
    return { ...defaults, ...parsed, settingsVersion: SETTINGS_VERSION };
  } catch {
    return defaults;
  }
}

export function useSettings() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings);

  const applyTheme = useCallback((darkMode: boolean) => {
    if (typeof document === "undefined") return;
    if (darkMode) {
      document.body.classList.remove("light-mode");
      document.body.setAttribute("data-theme", "dark");
    } else {
      document.body.classList.add("light-mode");
      document.body.setAttribute("data-theme", "light");
    }
  }, []);

  const updateSettings = useCallback(
    (partial: Partial<AppSettings>) => {
      setSettings((prev) => {
        const next = { ...prev, ...partial };
        if (typeof window !== "undefined") {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        }
        if (partial.darkMode !== undefined) {
          applyTheme(partial.darkMode);
        }
        return next;
      });
    },
    [applyTheme]
  );

  // Apply theme on mount and whenever darkMode changes
  useEffect(() => {
    applyTheme(settings.darkMode);
  }, [settings.darkMode, applyTheme]);

  return { settings, updateSettings, applyTheme: () => applyTheme(settings.darkMode) };
}
