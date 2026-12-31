// Third-party libraries that only some pages need, loaded the first time a page asks for them.

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error(`${src} did not load`));
    };
    document.head.appendChild(script);
  });
}

// Runs `load` once; a failed attempt may be repeated.
function once(load: () => Promise<void>): () => Promise<void> {
  let promise: Promise<void> | null = null;
  return () => promise ||= load().catch((error) => { promise = null; throw error; });
}

export const loadVideoJs = once(() => loadScript("https://cdn.jsdelivr.net/npm/video.js@8.23.3/dist/alt/video.novtt.min.js"));

export const loadCharts = once(() => loadScript("https://cdn.jsdelivr.net/npm/chart.js@4.6.4/dist/chart.umd.min.js"));
