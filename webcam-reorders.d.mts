export interface Reorder {
  id: string;
  resortId: string;
  before: string[];
}

export interface ReorderPlan {
  ids: string[];
  move(resortId: string, index: number): number;
}

interface CatalogResort {
  id: string;
  links?: { video?: string; link?: string }[];
  webcams?: { video?: string; link?: string }[];
}

interface Favorite {
  resortId: string;
  webcamIndex: number;
}

export const REORDERS: Reorder[];
export const APPLIED_KEY: string;
export function planReorders(resorts: CatalogResort[], applied?: string[], reorders?: Reorder[]): ReorderPlan;
export function moveQuadSelections(selections: string[], plan: ReorderPlan): string[];
export function moveFavorites<T extends Favorite>(favorites: T[], plan: ReorderPlan): T[];
export function applyReorders(
  resorts: CatalogResort[],
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  reorders?: Reorder[],
): boolean;
