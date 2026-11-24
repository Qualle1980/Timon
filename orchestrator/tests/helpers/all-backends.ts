/**
 * Lifts the shipped denial (`TIMON_DENIED_BACKENDS`, Codex by default) for a
 * suite whose subject is a denied provider. What the denial itself does is
 * tested in `backends/denied-backends.test.ts`.
 */
process.env.TIMON_DENIED_BACKENDS = '';
