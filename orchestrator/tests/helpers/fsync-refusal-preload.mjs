/**
 * Preloaded into a forked backup worker (`NODE_OPTIONS=--import`) to reproduce
 * a filesystem that refuses fsync, without a Windows machine.
 *
 * TIMON_TEST_FSYNC_REFUSAL=readonly — Windows' rule: FlushFileBuffers needs a
 *   handle opened for writing, so fsync of a regular file opened read-only
 *   fails with EPERM.
 * TIMON_TEST_FSYNC_REFUSAL=all — every fsync of a regular file fails: a
 *   refusal the worker cannot work around.
 *
 * Directories are left alone: the worker never fsyncs them on Windows.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const mode = process.env.TIMON_TEST_FSYNC_REFUSAL;
if (mode === 'readonly' || mode === 'all') {
  const readOnly = new Set();
  const { openSync, closeSync, fsyncSync, fstatSync } = fs;
  const isReadOnly = (flags) => {
    if (flags === undefined || flags === null) return true;
    if (typeof flags === 'string') return flags === 'r' || flags === 'rs' || flags === 'sr';
    return (flags & 3) === fs.constants.O_RDONLY;
  };
  fs.openSync = (path, flags, ...rest) => {
    const fd = openSync(path, flags, ...rest);
    if (isReadOnly(flags)) readOnly.add(fd);
    else readOnly.delete(fd);
    return fd;
  };
  fs.closeSync = (fd) => {
    readOnly.delete(fd);
    return closeSync(fd);
  };
  fs.fsyncSync = (fd) => {
    if (fstatSync(fd).isFile() && (mode === 'all' || readOnly.has(fd))) {
      const err = new Error('EPERM: operation not permitted, fsync');
      Object.assign(err, { errno: -1, code: 'EPERM', syscall: 'fsync' });
      throw err;
    }
    return fsyncSync(fd);
  };
  syncBuiltinESMExports();
}
