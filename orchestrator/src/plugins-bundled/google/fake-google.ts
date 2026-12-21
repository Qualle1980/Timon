/**
 * A stand-in for the three Google hosts, used only by tests. It is a `fetch` that keeps calendars, events and documents in
 * memory and answers in Google's real shapes: the token call, the calendar list, events with etags and `If-Match`, the
 * Drive search (with its quoting), documents with tables, empty cells and several tabs, the Docs `batchUpdate` with a required
 * revision, and the .docx export. A test can also make it fail in one named way. It never touches the network.
 */

export const FAKE_REFRESH = 'rt-for-tests-only';
export const FAKE_SECRET = 'client-secret-for-tests-only';
export const FAKE_CLIENT_ID = 'client-id-for-tests.apps.example';

export type FakeRun = { text: string; bold?: boolean; object?: boolean };
export type FakePara = { runs: FakeRun[] };
export type FakeBlock = { para: FakePara } | { table: FakePara[][] };
export type FakeTab = { id: string; title: string; blocks: FakeBlock[] };
export type FakeDoc = { id: string; title: string; revision: number; tabs: FakeTab[]; mime: string; trashed: boolean; modified: string };

export const para = (text: string, bold = false): FakePara => ({ runs: [{ text, bold }] });
const textOf = (p: FakePara): string => p.runs.map((r) => (r.object ? '\uFFFC' : r.text)).join('');

type Json = Record<string, any>;
export type Logged = { method: string; url: URL; headers: Record<string, string>; body: string; redirect?: string };
type Interceptor = { match: (r: Logged) => boolean; answer: (r: Logged) => Response | Promise<Response> | 'network'; left: number };

export function createFakeGoogle() {
  const log: Logged[] = [];
  const interceptors: Interceptor[] = [];
  const state = {
    tokenSerial: 0, validToken: '', revoked: false, tokenCalls: 0, expiresIn: 3600,
    calendars: [] as Json[],
    events: new Map<string, Json[]>(),
    docs: new Map<string, FakeDoc>(),
    exportBytes: null as Uint8Array | null,
    eventSerial: 0,
    driveIgnoresMime: false,
  };
  const json = (status: number, body: unknown): Response => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const err = (status: number, word: string, message = 'a message that may quote private content'): Response => json(status, { error: { code: status, status: word, message } });

  // ---- documents ----
  type Rendered = { body: { content: Json[] }; paragraphs: Array<{ tab: string; p: FakePara; start: number; end: number }> };
  function render(tab: FakeTab): Rendered {
    const content: Json[] = [{ endIndex: 1, sectionBreak: {} }];
    const paragraphs: Rendered['paragraphs'] = [];
    let i = 1;
    const paragraphElement = (p: FakePara, start: number): Json => {
      let at = start;
      const elements = p.runs.map((r) => {
        const length = r.object ? 1 : r.text.length;
        const el: Json = r.object ? { startIndex: at, endIndex: at + 1, inlineObjectElement: { inlineObjectId: 'kix.x' } }
          : { startIndex: at, endIndex: at + length, textRun: { content: r.text, textStyle: r.bold ? { bold: true } : {} } };
        at += length;
        return el;
      });
      const total = at - start;
      // The paragraph mark is part of the last text run, as in Google's own answers.
      const last = p.runs[p.runs.length - 1];
      if (last && !last.object) { const el = elements[elements.length - 1]!; el.textRun.content += '\n'; el.endIndex += 1; }
      else elements.push({ startIndex: at, endIndex: at + 1, textRun: { content: '\n', textStyle: {} } });
      return { startIndex: start, endIndex: start + total + 1, paragraph: { elements, paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } };
    };
    for (const block of tab.blocks) {
      if ('para' in block) {
        const el = paragraphElement(block.para, i);
        paragraphs.push({ tab: tab.id, p: block.para, start: i, end: el.endIndex });
        content.push(el);
        i = el.endIndex;
      } else {
        const tableStart = i;
        let at = i + 1;
        const rows = block.table.map((cells) => {
          const rowStart = at;
          at += 1;
          const tableCells = cells.map((cell) => {
            const cellStart = at;
            const el = paragraphElement(cell, cellStart + 1);
            paragraphs.push({ tab: tab.id, p: cell, start: cellStart + 1, end: el.endIndex });
            at = el.endIndex;
            return { startIndex: cellStart, endIndex: at, content: [el] };
          });
          return { startIndex: rowStart, endIndex: at, tableCells };
        });
        content.push({ startIndex: tableStart, endIndex: at, table: { rows: rows.length, columns: block.table[0]?.length ?? 0, tableRows: rows } });
        i = at;
      }
    }
    return { body: { content }, paragraphs };
  }
  const tabJson = (tab: FakeTab): Json => ({ tabProperties: { tabId: tab.id, title: tab.title, index: 0 }, documentTab: { body: render(tab).body } });

  function applyBatch(doc: FakeDoc, requests: Json[]): Response | null {
    for (const r of requests) {
      const tabId = (r.insertText?.location?.tabId ?? r.deleteContentRange?.range?.tabId) as string | undefined;
      const tab = doc.tabs.find((t) => t.id === tabId) ?? (doc.tabs.length === 1 ? doc.tabs[0]! : undefined);
      if (!tab) return err(400, 'INVALID_ARGUMENT');
      const where = render(tab).paragraphs;
      if (r.insertText) {
        const index = r.insertText.location.index as number;
        const hit = where.find((w) => index >= w.start && index <= w.end - 1);
        if (!hit) return err(400, 'INVALID_ARGUMENT');
        const offset = index - hit.start;
        // The new text takes the style of the text just before it.
        let seen = 0;
        let done = false;
        for (const run of hit.p.runs) {
          const length = run.object ? 1 : run.text.length;
          if (!run.object && !done && (offset <= seen + length) && (offset > seen || (offset === 0 && seen === 0))) {
            const cut = offset - seen;
            run.text = run.text.slice(0, cut) + r.insertText.text + run.text.slice(cut);
            done = true;
          }
          seen += length;
        }
        if (!done) hit.p.runs.push({ text: r.insertText.text });
        splitNewlines(tab, hit.p);
      } else if (r.deleteContentRange) {
        const { startIndex, endIndex } = r.deleteContentRange.range as { startIndex: number; endIndex: number };
        const hit = where.find((w) => startIndex >= w.start && endIndex <= w.end - 1 && endIndex > startIndex);
        if (!hit) return err(400, 'INVALID_ARGUMENT', 'the range includes the final paragraph mark or crosses a paragraph');
        let seen = 0;
        for (const run of hit.p.runs) {
          const length = run.object ? 1 : run.text.length;
          if (!run.object) {
            const from = Math.max(startIndex - hit.start, seen) - seen;
            const to = Math.min(endIndex - hit.start, seen + length) - seen;
            if (to > from) run.text = run.text.slice(0, from) + run.text.slice(to);
          }
          seen += length;
        }
        hit.p.runs = hit.p.runs.filter((run) => run.object || run.text.length > 0 || hit.p.runs.length === 1);
      } else return err(400, 'INVALID_ARGUMENT');
    }
    return null;
  }
  /** A line break inside inserted text starts a new paragraph (only in the body in this stand-in). */
  function splitNewlines(tab: FakeTab, p: FakePara): void {
    const full = textOf(p);
    if (!full.includes('\n')) return;
    const at = tab.blocks.findIndex((b) => 'para' in b && b.para === p);
    if (at < 0) return;
    const parts = full.split('\n');
    const bold = p.runs[0]?.bold ?? false;
    p.runs = [{ text: parts[0]!, bold }];
    tab.blocks.splice(at + 1, 0, ...parts.slice(1).map((t) => ({ para: { runs: [{ text: t, bold }] } })));
  }

  const docJson = (doc: FakeDoc, tabs: boolean): Json => ({
    documentId: doc.id, title: doc.title, revisionId: `rev-${doc.revision}`,
    ...(tabs ? { tabs: doc.tabs.map(tabJson) } : { body: render(doc.tabs[0]!).body }),
  });
  const docText = (doc: FakeDoc): string => doc.tabs.flatMap((t) => render(t).paragraphs.map((w) => textOf(w.p))).join('\n');

  // ---- events ----
  const startMs = (e: Json): number => Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00Z`);
  const endMs = (e: Json): number => Date.parse(e.end.dateTime ?? `${e.end.date}T00:00:00Z`);

  async function handle(req: Logged): Promise<Response> {
    const { url } = req;
    const host = url.hostname;
    if (host === 'oauth2.googleapis.com' && url.pathname === '/token') {
      state.tokenCalls += 1;
      const form = new URLSearchParams(req.body);
      if (state.revoked || form.get('refresh_token') !== FAKE_REFRESH) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      if (form.get('client_secret') !== FAKE_SECRET || form.get('client_id') !== FAKE_CLIENT_ID || form.get('grant_type') !== 'refresh_token') return json(401, { error: 'invalid_client' });
      state.tokenSerial += 1;
      state.validToken = `at-${state.tokenSerial}`;
      return json(200, { access_token: state.validToken, expires_in: state.expiresIn, token_type: 'Bearer' });
    }
    if (!['www.googleapis.com', 'docs.googleapis.com'].includes(host)) return err(404, 'NOT_FOUND');
    if (req.headers.authorization !== `Bearer ${state.validToken}` || !state.validToken) return err(401, 'UNAUTHENTICATED');
    const path = decodeURIComponent(url.pathname);

    if (host === 'www.googleapis.com') {
      if (path === '/calendar/v3/users/me/calendarList') return json(200, { items: state.calendars });
      const created = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(path);
      if (created && req.method === 'POST') {
        const list = state.events.get(created[1]!);
        if (!list) return err(404, 'NOT_FOUND');
        state.eventSerial += 1;
        const body = JSON.parse(req.body) as Json;
        const event: Json = { id: `ev${state.eventSerial}`, etag: '"1"', status: 'confirmed', organizer: { self: true, email: 'me@example.org' }, creator: { self: true }, ...body };
        // Google answers a timed event with an offset; a stand-in does the same for Europe/Berlin only.
        if (event.start.dateTime && event.start.timeZone === 'Europe/Berlin') {
          for (const side of ['start', 'end'] as const) {
            const local = event[side].dateTime as string;
            const probe = Date.parse(`${local}Z`) - 3_600_000;
            const summer = probe >= Date.parse('2027-03-28T01:00:00Z') && probe < Date.parse('2027-10-31T01:00:00Z');
            event[side] = { ...event[side], dateTime: `${local}${summer ? '+02:00' : '+01:00'}` };
          }
        }
        list.push(event);
        return json(200, event);
      }
      const ev = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/(.+))?$/.exec(path);
      if (ev) {
        const list = state.events.get(ev[1]!);
        if (!list) return err(404, 'NOT_FOUND');
        const id = ev[2];
        if (req.method === 'GET' && !id) {
          const min = Date.parse(url.searchParams.get('timeMin') ?? '1970-01-01T00:00:00Z');
          const max = Date.parse(url.searchParams.get('timeMax') ?? '2100-01-01T00:00:00Z');
          const q = url.searchParams.get('q')?.toLowerCase();
          const items = list.filter((e) => e.recurrence === undefined && startMs(e) < max && endMs(e) > min && (!q || JSON.stringify([e.summary, e.location, e.description]).toLowerCase().includes(q)))
            .sort((a, b) => startMs(a) - startMs(b));
          return json(200, { items });
        }
        const found = list.find((e) => e.id === id);
        if (!found) return err(404, 'NOT_FOUND');
        if (req.method === 'GET') return json(200, found);
        const match = req.headers['if-match'];
        if (match && match !== found.etag) return err(412, 'CONDITION_NOT_MET');
        if (req.method === 'PATCH') {
          // Like Google: nested objects are merged, null removes a field, and a time with both a date and a dateTime is refused.
          const patch = JSON.parse(req.body) as Json;
          const merged: Json = structuredClone(found);
          for (const [key, value] of Object.entries(patch)) {
            if (value && typeof value === 'object' && !Array.isArray(value) && merged[key] && typeof merged[key] === 'object') {
              Object.assign(merged[key], value);
              for (const k of Object.keys(merged[key])) if (merged[key][k] === null) delete merged[key][k];
            } else merged[key] = value;
          }
          for (const side of ['start', 'end']) if (merged[side]?.date !== undefined && merged[side]?.dateTime !== undefined) return err(400, 'INVALID_ARGUMENT');
          for (const k of Object.keys(found)) delete found[k];
          Object.assign(found, merged);
          found.etag = `"${Number(found.etag.replace(/"/g, '')) + 1}"`;
          return json(200, found);
        }
        if (req.method === 'DELETE') { list.splice(list.indexOf(found), 1); return json(204, null); }
      }
      if (path === '/drive/v3/files' && req.method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const name = /name contains '((?:[^'\\]|\\.)*)'/.exec(q);
        const wanted = name ? name[1]!.replace(/\\(.)/g, '$1').toLowerCase() : null;
        const onlyDocs = q.includes("mimeType = 'application/vnd.google-apps.document'") && !state.driveIgnoresMime;
        const files = [...state.docs.values()].filter((d) => (!onlyDocs || d.mime === 'application/vnd.google-apps.document')
          && (!q.includes('trashed = false') || !d.trashed || state.driveIgnoresMime) && (wanted === null || d.title.toLowerCase().includes(wanted)))
          .map((d) => ({ id: d.id, name: d.title, mimeType: d.mime, modifiedTime: d.modified, ownedByMe: true, trashed: d.trashed }));
        return json(200, { files });
      }
      const exported = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path);
      if (exported) {
        const doc = state.docs.get(exported[1]!);
        if (!doc) return err(404, 'NOT_FOUND');
        const bytes = state.exportBytes ?? Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`fake docx of ${doc.id}: ${docText(doc)}`)]);
        return new Response(Buffer.from(bytes), { status: 200, headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } });
      }
      return err(404, 'NOT_FOUND');
    }

    const m = /^\/v1\/documents\/([^/:]+)(:batchUpdate)?$/.exec(path);
    if (!m) return err(404, 'NOT_FOUND');
    const doc = state.docs.get(m[1]!);
    if (!doc) return err(404, 'NOT_FOUND');
    if (!m[2]) return json(200, docJson(doc, url.searchParams.get('includeTabsContent') === 'true'));
    const body = JSON.parse(req.body) as { requests: Json[]; writeControl?: { requiredRevisionId?: string } };
    if (body.writeControl?.requiredRevisionId && body.writeControl.requiredRevisionId !== `rev-${doc.revision}`) {
      return err(400, 'FAILED_PRECONDITION', 'Precondition check failed: the required revision is out of date');
    }
    // All or nothing: a bad request leaves the document as it was.
    const before = structuredClone(doc.tabs);
    const failed = applyBatch(doc, body.requests);
    if (failed) { doc.tabs = before; return failed; }
    doc.revision += 1;
    return json(200, { documentId: doc.id, replies: body.requests.map(() => ({})), writeControl: { requiredRevisionId: `rev-${doc.revision}` } });
  }

  const fetchFake = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const req: Logged = { method: init?.method ?? 'GET', url, headers, body: typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '', redirect: init?.redirect };
    log.push(req);
    const hit = interceptors.find((i) => i.left > 0 && i.match(req));
    if (hit) {
      hit.left -= 1;
      const answer = await hit.answer(req);
      if (answer === 'network') throw new TypeError('fetch failed');
      return answer;
    }
    return handle(req);
  }) as typeof fetch;

  return {
    fetch: fetchFake, log, state,
    /** Answer the next `times` matching requests in a chosen way (a Response, or `'network'` for a dropped connection). */
    intercept(match: Interceptor['match'], answer: Interceptor['answer'], times = 1): void { interceptors.push({ match, answer, left: times }); },
    json, err,
    expireToken(): void { state.validToken = `old-${state.validToken}`; },
    /** Somebody else changes the document. */
    touch(id: string): void { state.docs.get(id)!.revision += 1; },
    addCalendar(c: Json, events: Json[] = []): void { state.calendars.push(c); state.events.set(c.id, events); },
    addDoc(doc: Partial<FakeDoc> & { id: string; tabs: FakeTab[] }): FakeDoc {
      const full: FakeDoc = { title: 'Doc', revision: 1, mime: 'application/vnd.google-apps.document', trashed: false, modified: '2027-03-01T10:00:00Z', ...doc };
      state.docs.set(full.id, full);
      return full;
    },
    render, docText, textOf,
    writes: (): Logged[] => log.filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.url.hostname !== 'oauth2.googleapis.com'),
  };
}
export type FakeGoogle = ReturnType<typeof createFakeGoogle>;
