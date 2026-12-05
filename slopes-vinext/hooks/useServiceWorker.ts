"use client";

import { useEffect } from "react";

// Matches pwa.js on the main site: the worker activates itself on install, so a deploy reaches open tabs with one
// reload and no prompt. The first claim of a page that had no worker yet needs no reload.
export function useServiceWorker() {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") return;

    let controller = navigator.serviceWorker.controller;
    let refreshing = false;
    const onControllerChange = () => {
      const replaced = controller;
      controller = navigator.serviceWorker.controller;
      if (replaced && !refreshing) {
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
