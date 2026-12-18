import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generalRedirectHref } from '../../lib/board-project';

const dir = join(process.cwd(), 'src', 'plugins-client');

test('/general has no menu entry and forwards to the cockpit, the former P13 page stays behind ?p13=1', () => {
  const plugin = readFileSync(join(dir, 'general.tsx'), 'utf8');
  assert.doesNotMatch(plugin, /nav\.general/, 'the General talks on the cockpit, no menu entry of its own');
  assert.match(plugin, /registerNavItem[\s\S]*href: '\/briefings'/, 'the briefing archive has a menu entry');
  assert.match(plugin, /import\('\.\/general\/general-cockpit'\)/, 'the route loads its redirect on demand');
  assert.match(plugin, /registerPage\(ctx, \{ route: '\/general', Component: GeneralRedirect \}\)/, 'old links still land');
  assert.doesNotMatch(plugin, /general-page/, 'the P13 page is reached through the redirect only');

  const route = readFileSync(join(dir, 'general', 'general-cockpit.tsx'), 'utf8');
  assert.doesNotMatch(route, /<CockpitBoard \/>/, 'no second board');
  assert.match(route, /router\.replace\(href\)/);
  assert.match(route, /get\('p13'\) === '1'/);
  assert.match(route, /import\('\.\/general-page'\)/);

  // Kept as it was: `general-person-proxy.test.ts` reads its source.
  assert.ok(existsSync(join(dir, 'general', 'general-page.tsx')));
});

test('the redirect keeps the board focus of the link, nothing else', () => {
  const params = (query: string) => new URLSearchParams(query);
  assert.equal(generalRedirectHref(null), '/');
  assert.equal(generalRedirectHref(params('')), '/');
  assert.equal(generalRedirectHref(params('focus=')), '/');
  assert.equal(generalRedirectHref(params('focus=%20%20')), '/');
  assert.equal(generalRedirectHref(params('focus=trinkwasser')), '/?focus=trinkwasser');
  assert.equal(generalRedirectHref(params('focus=a%20b&x=1')), '/?focus=a%20b');
});
