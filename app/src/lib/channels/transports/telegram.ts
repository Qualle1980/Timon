import { requireEnv } from '../config';
import { sendMessage, type DeliveryProgress } from '../telegram-api';
import type { TelegramChannelConfig } from '../types';

export type TelegramReplyContext = { chat_id: number; user_id?: number };

export async function replyTelegram(
  cfg: TelegramChannelConfig,
  ctx: TelegramReplyContext,
  text: string,
  progress?: DeliveryProgress,
): Promise<void> {
  const token = requireEnv(cfg.bot_token_env);
  await sendMessage(token, ctx.chat_id, text, progress);
}

/**
 * Both the chat and the sender must be in `allowed_chat_ids`. An empty,
 * missing or unreadable list refuses every chat (including setups that used
 * to treat empty as "allow all"). Without `from`, the message is refused.
 * In a private chat the two ids are the same; in a group they differ.
 */
export function isAllowedChat(
  cfg: TelegramChannelConfig,
  chatId: number,
  fromId: number | undefined,
): boolean {
  const list = cfg.allowed_chat_ids;
  if (!Array.isArray(list) || list.length === 0) return false;
  if (fromId === undefined || !Number.isSafeInteger(fromId)) return false;
  return list.includes(chatId) && list.includes(fromId);
}
