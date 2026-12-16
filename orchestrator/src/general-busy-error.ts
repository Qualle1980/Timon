/**
 * A person wants to work in one General conversation while the General is still busy in another
 * one (a turn, a helper of its own process, a question card). Nothing is stopped: the person
 * waits or stops it there. Answered as 409 `general_busy_elsewhere`.
 */
export class GeneralBusyElsewhereError extends Error {
  constructor(readonly missionId: string, readonly title: string | null) {
    super(`the General is still working in another conversation${title ? ` ("${title}")` : ''}`);
    this.name = 'GeneralBusyElsewhereError';
  }
}
