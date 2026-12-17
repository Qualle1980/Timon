/**
 * Fork entry point of the backup check (`backup-check.ts`). It opens no daemon database module: the archive's own
 * copy is the only database it touches, and the folder it works in belongs to the parent, which removes it.
 */
import { checkBackupArchive, type BackupCheckReply, type BackupCheckRequest } from './backup-check.js';
import { loadConfig, setConfig } from './config/load.js';

if (process.send) {
  process.once('message', (request: BackupCheckRequest) => {
    void (async () => {
      let reply: BackupCheckReply;
      try {
        // `tar` is the pinned binary the daemon uses (export.ts reads it from the configuration).
        const cfg = loadConfig(undefined, { readonly: true });
        cfg.host.binaries.tar = request.tarPin;
        setConfig(cfg);
        reply = await checkBackupArchive(request);
      } catch (err) {
        reply = { ok: false, code: 'error', message: (err as Error).message };
      }
      if (process.connected) process.send!(reply, () => { if (process.connected) process.disconnect!(); });
    })();
  });
}
