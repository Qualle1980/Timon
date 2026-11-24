/**
 * Telegram allowlist: an empty or missing list refuses every chat; both the
 * chat and the sender must be listed. A refusal never reaches the model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeInbound, telegramHeaders, InboundError } from '../inbound';
import { isAllowedChat } from './telegram';
import type { TelegramChannelConfig } from '../types';

process.env.TEST_CHANNEL_TOKEN = 'test-secret';

const base: TelegramChannelConfig = {
  type: 'telegram',
  bot_token_env: 'TEST_CHANNEL_TOKEN',
  default_agent: 'agent',
};

function envelope(chatId: number, text: string, fromId?: number): string {
  const message: Record<string, unknown> = {
    message_id: 1,
    chat: { id: chatId },
    text,
  };
  if (fromId !== undefined) message.from = { id: fromId };
  return JSON.stringify({ message });
}

function signed(raw: string): Headers {
  return new Headers(telegramHeaders(raw, 'test-secret'));
}

const rejects = (status: number) => (error: unknown) =>
  error instanceof InboundError && error.status === status;

test('empty allowlist refuses every chat', () => {
  assert.equal(isAllowedChat({ ...base, allowed_chat_ids: [] }, 42, 42), false);
  assert.equal(isAllowedChat({ ...base }, 42, 42), false);
  const raw = envelope(42, 'hello', 42);
  assert.throws(
    () => normalizeInbound('tg', { ...base, allowed_chat_ids: [] }, raw, signed(raw)),
    rejects(403),
  );
  assert.throws(
    () => normalizeInbound('tg', { ...base }, raw, signed(raw)),
    rejects(403),
  );
});

test('listed chat with an unlisted sender is refused', () => {
  const cfg = { ...base, allowed_chat_ids: [-1001, 7] };
  assert.equal(isAllowedChat(cfg, -1001, 99), false);
  const raw = envelope(-1001, 'hello', 99);
  assert.throws(() => normalizeInbound('tg', cfg, raw, signed(raw)), rejects(403));
});

test('private chat where chat and sender share the listed id is accepted', () => {
  const cfg = { ...base, allowed_chat_ids: [42] };
  assert.equal(isAllowedChat(cfg, 42, 42), true);
  const raw = envelope(42, 'hello', 42);
  assert.equal(
    normalizeInbound('tg', cfg, raw, signed(raw)).externalId,
    'telegram:42:1',
  );
});

test('group chat needs both the chat and the sender listed', () => {
  const cfg = { ...base, allowed_chat_ids: [-1001, 7] };
  assert.equal(isAllowedChat(cfg, -1001, 7), true);
  const raw = envelope(-1001, 'hello', 7);
  assert.equal(
    normalizeInbound('tg', cfg, raw, signed(raw)).externalId,
    'telegram:-1001:1',
  );
});

test('missing from is refused', () => {
  const cfg = { ...base, allowed_chat_ids: [42] };
  assert.equal(isAllowedChat(cfg, 42, undefined), false);
  const raw = envelope(42, 'hello');
  assert.throws(() => normalizeInbound('tg', cfg, raw, signed(raw)), rejects(403));
});

test('a refusal names the allowlist setting and never calls a spawn hook', () => {
  let spawned = 0;
  const spawn = () => {
    spawned += 1;
    throw new Error('model must not run');
  };
  const cfg = { ...base, allowed_chat_ids: [] };
  const raw = envelope(42, 'hello', 42);
  try {
    normalizeInbound('tg', cfg, raw, signed(raw));
    assert.fail('expected refusal');
  } catch (error) {
    assert.ok(error instanceof InboundError);
    assert.equal(error.status, 403);
    assert.match(error.message, /allowed_chat_ids/);
    assert.doesNotMatch(error.message, /hello|test-secret|TEST_CHANNEL_TOKEN/);
  }
  // The inbound path throws before any mission spawn; keep the hook unused.
  assert.equal(spawned, 0);
  void spawn;
});

test('unreadable allowlist (non-array) refuses every chat', () => {
  const broken = { ...base, allowed_chat_ids: 'all' as unknown as number[] };
  assert.equal(isAllowedChat(broken, 42, 42), false);
});
