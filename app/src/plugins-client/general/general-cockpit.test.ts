import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.cwd(), 'src', 'plugins-client');

test('/general registers the cockpit board, the former P13 page stays behind ?p13=1', () => {
  const plugin = readFileSync(join(dir, 'general.tsx'), 'utf8');
  assert.match(plugin, /import\('\.\/general\/general-cockpit'\)/, 'the route loads the cockpit on demand');
  assert.match(plugin, /registerPage\(ctx, \{ route: '\/general', Component: GeneralCockpit \}\)/);
  assert.doesNotMatch(plugin, /general-page/, 'the P13 page is reached through the cockpit only');

  const cockpit = readFileSync(join(dir, 'general', 'general-cockpit.tsx'), 'utf8');
  assert.match(cockpit, /<CockpitBoard \/>/);
  assert.match(cockpit, /get\('p13'\) === '1'/);
  assert.match(cockpit, /import\('\.\/general-page'\)/);
  // The project picker sits outside the board, above its two swipe panes, so
  // the phone shows it on both (the phone risk of the concept).
  const picker = cockpit.indexOf('<BoardProjectPicker focus={focus} />');
  assert.ok(picker > 0 && picker < cockpit.indexOf('<CockpitBoard />'), 'the picker comes before the board');

  // Kept as it was: `general-person-proxy.test.ts` reads its source.
  assert.ok(existsSync(join(dir, 'general', 'general-page.tsx')));
});
