import { installTestOwner } from '../src/server/auth.js';

// Tests TRUNCATE/insert freely, so they must only ever touch a throwaway database.
// See README "Run tests": create a dedicated DB and export DATABASE_URL.
// @ts-expect-error shared Node script has no TS build step
import { assertTestDatabase } from '../scripts/test-db-target.mjs';
assertTestDatabase(process.env.DATABASE_URL);

// A git hook running the tests (pre-push) exports GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE …; any git a test spawns
// would then act on the real repository. Tests never need them.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

installTestOwner('test-owner-token', { id: '00000000-0000-4000-8000-000000000001' });
installTestOwner('test-owner-two-token', { id: '00000000-0000-4000-8000-000000000002' });

// jsdom does not implement the native dialog lifecycle.
if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.close = function () { this.open = false; };
}
// Layout-sensitive UI defaults to the narrow layout in jsdom; browser QA covers real widths.
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (media) => ({ matches: media === '(max-width: 719px)', media, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return true; } });
}
