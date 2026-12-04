// App build version — bump on every release.
// UploadCentre clears its saved upload activity when this changes, so
// the activity page opens clean after each update instead of piling up
// old operations ("تبقى صفحة نظيفة"). The staged queue (IndexedDB,
// pendingStore.js) and the draft summary/description are NOT
// version-gated and survive updates.
export const APP_VERSION = '35.3.1';
