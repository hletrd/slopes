// Labels for the slope map viewer, built from the site's translations (lang/*.json).
export const slopeMapText = t => ({
  ...Object.fromEntries(['easy', 'intermediate', 'advanced', 'expert', 'open', 'grooming', 'closed', 'unnamed', 'unnamedLift',
    'fullscreen', 'resetView', 'standalone', 'length', 'drop', 'elevation', 'grade', 'maxGrade', 'width',
    'seats', 'seatsValue', 'speed', 'capacity', 'capacityValue', 'grip', 'detachable', 'fixedGrip', 'maker', 'year'].map(key => [key, t(`slopeMap.${key}`)])),
  sessions: Object.fromEntries(['dawn', 'day', 'night', 'late'].map(key => [key, t(`slopeStatus.sessions.${key}`)])),
  liftTypes: Object.fromEntries(['chair_lift', 'gondola', 'cable_car', 'drag_lift', 't-bar', 'magic_carpet', 'mixed_lift']
    .map(key => [key, t(`slopeMap.liftTypes.${key}`)])),
});
