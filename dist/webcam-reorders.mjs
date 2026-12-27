// Saved favorites and quad view slots point at a camera by its position in the resort's catalog. When a resort's
// cameras are put in a new order, each entry here lists the resort's streams in the order they had before, so a saved
// position can be moved to the same camera's new position. Shared by main.js and vinext, which keep their state in the
// same localStorage keys.
export const REORDERS = [
  {
    id: 'vivaldi-2026-12-27',
    resortId: 'vivaldi',
    before: [
      '8:TW0014A15451', '11:TD0314A17496', '2:TW0014A15451', '4:XU0121A37907', '1:TW0014A15451', '2:XU0121A37904',
      '5:XU0121A37904', '4:TW0014A15451', '10:TW0014A15451', '10:TD0314A17496', '5:TW0014A15451', '8:XU0121A37904',
      '6:TW0014A15451', '9:TW0014A15451', '16:TD0314A17496', '12:TD0314A17496', '2:TD0314A17496',
    ],
  },
];

export const APPLIED_KEY = 'webcamReorders';

const streamOf = webcam => webcam?.video || webcam?.link || '';

// Works out which reorders the loaded catalog has gone through and that this browser has not applied yet. A reorder
// whose resort still has the old order is left for a later load, so new code running on an old catalog changes nothing.
export function planReorders(resorts, applied = [], reorders = REORDERS) {
  const steps = [];
  for (const reorder of reorders) {
    if (applied.includes(reorder.id)) continue;
    const resort = resorts.find(r => r.id === reorder.resortId);
    if (!resort) continue;
    const now = (resort.links || resort.webcams || []).map(streamOf);
    if (now.length === reorder.before.length && now.every((stream, i) => stream === reorder.before[i])) continue;
    steps.push({ id: reorder.id, resortId: reorder.resortId, to: reorder.before.map(stream => now.indexOf(stream)) });
  }
  return {
    ids: steps.map(step => step.id),
    // The new position of a saved one, or -1 when that camera is no longer in the catalog.
    move(resortId, index) {
      for (const step of steps) {
        if (step.resortId !== resortId || index < 0) continue;
        index = index < step.to.length ? step.to[index] : -1;
      }
      return index;
    },
  };
}

// Quad view slots are stored as "resortId||index"; an empty slot or one whose camera is gone becomes "".
export function moveQuadSelections(selections, plan) {
  return selections.map(value => {
    if (typeof value !== 'string' || !value.includes('||')) return value;
    const [resortId, indexText] = value.split('||');
    const index = parseInt(indexText, 10);
    if (Number.isNaN(index)) return value;
    const moved = plan.move(resortId, index);
    if (moved === index) return value;
    return moved < 0 ? '' : `${resortId}||${moved}`;
  });
}

// Favorites keep their other fields; one whose camera is gone is dropped.
export function moveFavorites(favorites, plan) {
  return favorites.flatMap(favorite => {
    const moved = plan.move(favorite.resortId, favorite.webcamIndex);
    if (moved === favorite.webcamIndex) return [favorite];
    return moved < 0 ? [] : [{ ...favorite, webcamIndex: moved }];
  });
}

const FAVORITES_KEY = 'webcamFavorites';
const QUAD_KEY = 'quadViewSelections';

function readJson(storage, key, fallback) {
  try {
    const value = JSON.parse(storage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

// Moves the saved favorites and quad view slots in storage to the loaded catalog's order and records the reorders as
// applied. Returns true when anything was rewritten, so the caller can read its state again.
export function applyReorders(resorts, storage, reorders = REORDERS) {
  try {
    const applied = readJson(storage, APPLIED_KEY, []);
    const plan = planReorders(resorts, Array.isArray(applied) ? applied : [], reorders);
    if (plan.ids.length === 0) return false;
    let changed = false;
    const favorites = readJson(storage, FAVORITES_KEY, null);
    if (Array.isArray(favorites)) {
      const moved = moveFavorites(favorites, plan);
      if (JSON.stringify(moved) !== JSON.stringify(favorites)) {
        storage.setItem(FAVORITES_KEY, JSON.stringify(moved));
        changed = true;
      }
    }
    const quad = readJson(storage, QUAD_KEY, null);
    if (Array.isArray(quad)) {
      const moved = moveQuadSelections(quad, plan);
      if (moved.some((value, i) => value !== quad[i])) {
        storage.setItem(QUAD_KEY, JSON.stringify(moved));
        changed = true;
      }
    }
    storage.setItem(APPLIED_KEY, JSON.stringify([...(Array.isArray(applied) ? applied : []), ...plan.ids]));
    return changed;
  } catch {
    return false;
  }
}
