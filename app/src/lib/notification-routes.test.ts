/**
 * Every notification call the webview makes must have a proxy route that
 * exports its method. A missing one answers 404 and nothing else notices:
 * the card's "seen" call had a daemon route and no app route, so the ring
 * never calmed down.
 *
 * The calls are read from the source, not listed here. A URL used in a way
 * this reader does not follow fails the test instead of being skipped.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const SRC = join(process.cwd(), 'src');
const API = join(SRC, 'app', 'api');
const PREFIX = '/api/ui/notifications';
/** Stands for one `${…}` of a template URL. */
const PARAM = '\u0000';

type Call = { method: string; path: string; where: string };

/** The URL a literal or template spells, without its query; `null` if it is not a string. */
function urlOf(node: ts.Node): string | null {
  let text: string;
  if (ts.isStringLiteralLike(node)) text = node.text;
  else if (ts.isTemplateExpression(node)) text = node.head.text + node.templateSpans.map((span) => PARAM + span.literal.text).join('');
  else return null;
  return text.split('?')[0]!;
}

function isFetch(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch';
}

/** The literal method of a `fetch` call, GET without one; `null` when it cannot be read. */
function methodOf(call: ts.CallExpression): string | null {
  const init = call.arguments[1];
  if (!init) return 'GET';
  if (!ts.isObjectLiteralExpression(init) || init.properties.some(ts.isSpreadAssignment)) return null;
  const property = init.properties.find((p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === 'method');
  if (!property) return 'GET';
  return ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer)
    ? property.initializer.text.toUpperCase()
    : null;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function callsIn(file: string): { calls: Call[]; unread: string[] } {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const calls: Call[] = [];
  const unread: string[] = [];
  const at = (node: ts.Node) => `${relative(SRC, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const add = (call: ts.CallExpression, path: string) => {
    const method = methodOf(call);
    if (method) calls.push({ method, path, where: at(call) });
    else unread.push(at(call));
  };

  walk(source, (node) => {
    const path = urlOf(node);
    if (path === null || !path.startsWith(PREFIX)) return;
    const parent = node.parent;
    if (isFetch(parent) && parent.arguments[0] === node) {
      add(parent, path);
      return;
    }
    // `const URL_OF = (event) => `…`;` then `fetch(URL_OF(event), …)`.
    if (ts.isArrowFunction(parent) && parent.body === node && ts.isVariableDeclaration(parent.parent) && ts.isIdentifier(parent.parent.name)) {
      const helper = parent.parent.name;
      walk(source, (use) => {
        if (!ts.isIdentifier(use) || use === helper || use.text !== helper.text) return;
        const url = use.parent;
        if (ts.isCallExpression(url) && url.expression === use && isFetch(url.parent) && url.parent.arguments[0] === url) add(url.parent, path);
        else unread.push(at(use));
      });
      return;
    }
    unread.push(at(node));
  });
  return { calls, unread };
}

/** The route file serving a path: static folders first, a `${…}` segment only by a `[name]` folder. */
function routeFile(path: string): string | null {
  let folder = API;
  for (const segment of path.slice('/api/'.length).split('/')) {
    const folders = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    // A segment only partly dynamic matches no folder.
    const next = folders.find((name) => (segment === PARAM ? /^\[[^.\]]+\]$/.test(name) : name === segment));
    if (!next) return null;
    folder = join(folder, next);
  }
  const file = join(folder, 'route.ts');
  return existsSync(file) ? file : null;
}

function exportsMethod(file: string, method: string): boolean {
  return new RegExp(`^export (?:async )?(?:function|const) ${method}\\b`, 'm').test(readFileSync(file, 'utf8'));
}

test('every notification call of the app has a route that exports its method', () => {
  const files = readdirSync(SRC, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
  const found = files.map(callsIn);
  const calls = found.flatMap((result) => result.calls);
  const unread = found.flatMap((result) => result.unread);

  assert.deepEqual(unread, [], 'notification URLs used in a way this test cannot follow');
  // There were 13 call sites when this was written: far fewer means the reader broke.
  assert.ok(calls.length >= 10, `only ${calls.length} notification calls found`);

  const missing = calls
    .filter(({ method, path }) => {
      const file = routeFile(path);
      return !file || !exportsMethod(file, method);
    })
    .map(({ method, path, where }) => `${method} ${path.replaceAll(PARAM, '[param]')} (${where})`);
  assert.deepEqual(missing, [], 'notification calls without a route');
});
