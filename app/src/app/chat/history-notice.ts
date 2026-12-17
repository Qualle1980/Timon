/**
 * What the empty thread says. A conversation whose history is still being read has no
 * messages yet, and "no messages" would be a lie: the empty text is only for a history
 * that was read and holds nothing.
 */
export type BindStatus = 'idle' | 'loading' | 'ready' | 'failed';

export type EmptyNotice = 'loading' | 'projectUnopened' | 'loadFailed' | 'newConversation' | 'missionEmpty';

export interface EmptyNoticeInput {
  bind: BindStatus;
  projectChatUnopened: boolean;
  freshStart: boolean;
}

export function emptyNoticeFor({ bind, projectChatUnopened, freshStart }: EmptyNoticeInput): EmptyNotice {
  if (bind === 'loading') return 'loading';
  if (projectChatUnopened) return 'projectUnopened';
  if (bind === 'failed') return 'loadFailed';
  if (freshStart) return 'newConversation';
  return 'missionEmpty';
}

/**
 * Where the status ends once the bind run is over. A run that bound set its own outcome
 * (`ready`, `failed`); one that found nothing to bind leaves `loading` behind, which would
 * hang for good. A failed read followed by a fresh start (the named conversation is gone and
 * the thread starts new) is not an error to show: the thread is simply new.
 */
export function bindStatusAfterRun(status: BindStatus, freshStart: boolean): BindStatus {
  if (status === 'loading') return 'idle';
  if (status === 'failed' && freshStart) return 'idle';
  return status;
}

/**
 * The run that was loading was cancelled by one that keeps the conversation on screen, so
 * nobody ends the loading any more: what is on screen is bound (`ready`) or a blank start.
 */
export function bindStatusWhenKept(status: BindStatus, bound: boolean): BindStatus {
  if (status !== 'loading') return status;
  return bound ? 'ready' : 'idle';
}
