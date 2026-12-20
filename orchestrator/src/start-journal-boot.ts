/**
 * Imported by `boot.ts` once the home is this daemon's: writes its start down, and how it ends.
 * `exit` runs for every stop that was asked for (code 0) and for an uncaught error (another code); a kill or a
 * power cut runs nothing, and the next start finds a run without an end (`start-journal.ts`).
 */
import { TIMON_HOME } from './paths.js';
import { recordEnd, recordStart } from './start-journal.js';

recordStart(TIMON_HOME);
process.on('exit', (code) => recordEnd(TIMON_HOME, code));
