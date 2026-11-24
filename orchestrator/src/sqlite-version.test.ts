// SQLite before 3.51.3 can corrupt a WAL database that two connections write to
// and checkpoint at the same instant (https://www.sqlite.org/wal.html, "WAL-reset
// bug"). Timon has such databases: the app and its workers share the channel store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

test('the bundled SQLite carries the WAL-reset fix', () => {
  const db = new Database(':memory:');
  try {
    const { v } = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    const [major = 0, minor = 0, patch = 0] = v.split('.').map(Number);
    assert.ok(major * 1_000_000 + minor * 1_000 + patch >= 3_051_003, `SQLite ${v} is older than 3.51.3`);
  } finally {
    db.close();
  }
});
