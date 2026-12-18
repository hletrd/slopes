export interface TimelapseText {
  title: string;
  play: string;
  pause: string;
  speed: string;
  close: string;
  last24h: string;
  loading: string;
  empty: string;
  error: string;
  hint?: string;
  dayLabel: (day: string) => string;
}
export interface TimelapseManifest {
  updated: string;
  interval: number;
  quiet: string | null;
  cameras: Record<string, { frames: number; first: string; last: string }>;
}
export function timelapseBase(hostname?: string): string;
export function kstStem(ms: number): string;
export function frameLabel(stem: string): string;
export function selectFrames(frames: string[], range: string, now?: number): string[];
export function loadTimelapseManifest(base?: string): Promise<TimelapseManifest | null>;
export function hasTimelapse(resortId: string, name: string, base?: string): Promise<boolean>;
export function openTimelapse(options: { resortId: string; name: string; title?: string; base?: string; text: TimelapseText }): { close: () => void };
