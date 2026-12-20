import assert from 'node:assert/strict';
import test from 'node:test';
import { pictureOrderKey, pictureOrdersOf, type PictureOrder } from './picture-orders';

const order = (patch: Partial<PictureOrder> = {}): PictureOrder => ({ name: 'film', got: 10, of: 15, state: 'waiting', ordered_at: 1, looked_at: 2, last_picture_at: 2, ...patch });

test('each state has its own line; an unknown one reads as stopped', () => {
  assert.equal(pictureOrderKey(order()), 'cockpit.board.pictures.waiting');
  assert.equal(pictureOrderKey(order({ looked_at: null })), 'cockpit.board.pictures.ordered');
  assert.equal(pictureOrderKey(order({ state: 'complete' })), 'cockpit.board.pictures.complete');
  assert.equal(pictureOrderKey(order({ state: 'bounced' })), 'cockpit.board.pictures.bounced');
  for (const state of ['login', 'failed', 'expired', 'new-state']) assert.equal(pictureOrderKey(order({ state })), 'cockpit.board.pictures.stopped');
});

test('a malformed answer shows nothing', () => {
  assert.deepEqual(pictureOrdersOf(null), []);
  assert.deepEqual(pictureOrdersOf({ orders: 'x' }), []);
  assert.equal(pictureOrdersOf({ orders: [order(), { name: 'x' }, null] }).length, 1);
});
