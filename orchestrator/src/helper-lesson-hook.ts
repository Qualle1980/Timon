/**
 * The stream hook for helper lessons. `agent.ts` calls it on every stored
 * event. The body is registered by `lessons.ts` once that module has loaded,
 * so this file does not import either of them (that import would be a cycle).
 * Until then, and on any throw, the stream is unchanged.
 */
type Observer = (missionId: string, type: string, payload: unknown) => void;

let observer: Observer = () => {};

/** Registers the recorder. The last registration wins, which tests rely on. */
export function setHelperLessonObserver(next: Observer): void {
  observer = next;
}

/** One stored stream event. Never throws: a lesson must not stop the turn. */
export function observeHelperLesson(missionId: string, type: string, payload: unknown): void {
  try {
    observer(missionId, type, payload);
  } catch (err) {
    console.error(`[lessons] helper run not recorded (${(err as Error).message})`);
  }
}
