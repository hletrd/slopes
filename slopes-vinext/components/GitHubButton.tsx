"use client";

import { useEffect, useRef, useState } from "react";

type Props = {
  href: string;
  text: string;
  label: string;
  icon?: string;
  showCount?: boolean;
};

// Draws the same button the main site gets from buttons.github.io. A plain link stands in until it is ready, and
// stays if the library does not load.
export function GitHubButton({ href, text, label, icon, showCount }: Props) {
  const slot = useRef<HTMLSpanElement>(null);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    let ended = false;
    let button: HTMLElement | undefined;
    import("github-buttons")
      .then(({ render }) => render({
        href,
        "data-text": text,
        "data-icon": icon,
        "data-show-count": showCount,
        "data-color-scheme": "no-preference: dark; light: dark; dark: dark;",
        "aria-label": label,
      }, (element) => {
        if (ended || !slot.current) return;
        button = element;
        slot.current.appendChild(element);
        setDrawn(true);
      }))
      .catch((error) => console.error("GitHub button failed:", error));
    return () => {
      ended = true;
      button?.remove();
    };
  }, [href, text, label, icon, showCount]);

  return (
    <>
      {!drawn && <a className="github-button" href={href} aria-label={label}>{text}</a>}
      <span ref={slot} />
    </>
  );
}
