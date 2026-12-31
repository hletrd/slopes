// Labels for the slope map viewer, built from the site's translations (lang/*.json).
export const slopeMapText = t => ({
  ...Object.fromEntries(['easy', 'intermediate', 'advanced', 'expert', 'open', 'grooming', 'closed', 'retired', 'unopened', 'unnamed', 'unnamedLift',
    'fullscreen', 'resetView', 'preview', 'minimap', 'standalone', 'locate', 'gpsMode', 'locationAway', 'locationDenied', 'locationFailed', 'bookmark', 'length', 'drop', 'elevation', 'grade', 'maxGrade', 'width',
    'seats', 'seatsValue', 'speed', 'capacity', 'capacityValue', 'grip', 'detachable', 'fixedGrip', 'maker', 'year', 'credits', 'loading'].map(key => [key, t(`slopeMap.${key}`)])),
  capture: t('buttons.capture'), captureHint: t('messages.captureHint'), captureError: t('errors.captureError'), savePhoto: t('buttons.savePhoto'), close: t('buttons.close'),
  sessions: Object.fromEntries(['dawn', 'day', 'night', 'late'].map(key => [key, t(`slopeStatus.sessions.${key}`)])),
  liftTypes: Object.fromEntries(['chair_lift', 'gondola', 'cable_car', 'drag_lift', 't-bar', 'magic_carpet', 'mixed_lift']
    .map(key => [key, t(`slopeMap.liftTypes.${key}`)])),
});
