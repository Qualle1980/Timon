/**
 * What the Google module may use, resolved at the moment of use. The switch is off by default. The sign-in lives in
 * two files of the folder `GOOGLE_DIR` (`client.json` and `zugang.json`); they are read when a token is needed, never
 * stored in the database, never logged, never put into an answer or an error text.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { settingBool, settingStr } from '../../settings.js';

export const GOOGLE_ENABLED_SETTING = 'GOOGLE_ENABLED';
export const GOOGLE_DIR_SETTING = 'GOOGLE_DIR';

export type GoogleCredentials = { clientId: string; clientSecret: string; refreshToken: string };

const ClientFile = z.object({ installed: z.object({ client_id: z.string().min(1), client_secret: z.string().min(1) }) });
const AccessFile = z.object({ refresh_token: z.string().min(1) });

export const googleEnabled = (): boolean => settingBool(GOOGLE_ENABLED_SETTING);
export const googleDir = (): string => settingStr(GOOGLE_DIR_SETTING).trim();

export class CredentialsError extends Error {
  constructor(public readonly reason: 'no_dir' | 'unreadable') { super(reason); }
}

/** Read the two files now. The error never names a value from them. */
export function loadCredentials(dir: string = googleDir()): GoogleCredentials {
  if (!dir) throw new CredentialsError('no_dir');
  try {
    const client = ClientFile.parse(JSON.parse(readFileSync(join(dir, 'client.json'), 'utf8'))).installed;
    const access = AccessFile.parse(JSON.parse(readFileSync(join(dir, 'zugang.json'), 'utf8')));
    return { clientId: client.client_id, clientSecret: client.client_secret, refreshToken: access.refresh_token };
  } catch {
    throw new CredentialsError('unreadable');
  }
}
