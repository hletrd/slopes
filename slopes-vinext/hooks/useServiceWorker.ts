"use client";

import { useEffect } from "react";

// Matches pwa.js on the main site: the worker activates itself on install, so a deploy reaches open tabs with one
// reload and no prompt. Pages come from the network first, so one that has only just opened already runs the new files
// and is left alone. So is a page whose first worker was the main site's: its scope covers /vinext/ until this app's
// own worker takes over.
const JUST_OPENED = 60 * 1000;

export function useServiceWorker() {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") return;

    let controller = navigator.serviceWorker.controller;
    let refreshing = false;
    const onControllerChange = () => {
      const replaced = controller;
      controller = navigator.serviceWorker.controller;
      if (!replaced || replaced.scriptURL !== controller?.scriptURL || performance.now() < JUST_OPENED) return;
      if (!refreshing) {
        refreshing = true;
        window.location.reload();
      }
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    let timer: ReturnType<typeof setInterval> | undefined;
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}service-worker.js`, { scope: import.meta.env.BASE_URL })
      .then((registration) => {
        timer = setInterval(() => { registration.update().catch(() => {}); }, 60 * 60 * 1000);
      })
      .catch((error) => console.error("Service worker registration failed:", error));

    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      clearInterval(timer);
    };
  }, []);
}
