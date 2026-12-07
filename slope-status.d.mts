export declare const SLOPE_SESSIONS: readonly ['dawn', 'day', 'night', 'late'];
export declare const HOUR_SLOTS: readonly ['dawn', 'day', 'grooming', 'night', 'late'];
export declare const SLOPE_STATUS_MAX_AGE: number;

export interface OperatingPhase {
  kind: 'open' | 'grooming';
  slot: 'dawn' | 'day' | 'grooming' | 'night' | 'late';
  range: string;
}

export interface ScheduleSlot {
  key: 'dawn' | 'day' | 'grooming' | 'night' | 'late';
  range: string;
  grooming: boolean;
  hasOpen: boolean;
  active: boolean;
}

export declare function levelClass(level?: string): string;
export declare function formatStatusTime(value?: string, now?: Date): string;
export declare function parseTimeRange(range?: string): { start: number; end: number } | null;
export declare function kstMinutesOfDay(now?: Date): number;
export declare function isTimeInRange(minutes: number, range?: string): boolean;
export declare function isStatusVisible(status?: { ok?: boolean; updatedAt?: string; slopes?: unknown[] } | null, now?: Date): boolean;
export declare function sortStatusItems<T extends { open?: boolean; grooming?: boolean }>(items?: T[]): { item: T; index: number }[];
export declare function currentOperatingPhase(status?: any, now?: Date): OperatingPhase | null;
export declare function scheduleSlots(status?: any, now?: Date): ScheduleSlot[];
export declare function itemDisplayName(item: { name: string; group?: string }): string;
