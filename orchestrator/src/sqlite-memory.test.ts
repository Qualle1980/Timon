/**
 * The database connection asks for a larger page cache and memory-mapped reads
 * (measured gain: see the commit message). `npm test -- src/sqlite-memory.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { db, SQLITE_CACHE_MB, SQLITE_MMAP_MB } = await import('./db.js');

test('the connection runs with the configured page cache and mmap size', () => {
  assert.equal(db.pragma('cache_size', { simple: true }), -SQLITE_CACHE_MB * 1024);
  assert.equal(db.pragma('mmap_size', { simple: true }), SQLITE_MMAP_MB * 1024 * 1024);
});
