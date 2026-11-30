/**
 * The switch of the Windows key-file ACL check (P22 S7,
 * `TIMON_SECRET_KEY_ACL_CHECK`, off by default).
 *
 * A leaf module on purpose: `settings.ts` installs the gate while it loads, and
 * `secrets/key.ts` sits in an import cycle with it (key -> host -> settings), so
 * the gate cannot live in `key.ts` itself. A process that never loads the
 * settings keeps the check off.
 */

let keyAclCheckGate: () => boolean = () => false;

/** Installs what decides whether the Windows key-file ACL is checked (`settings.ts`; tests). */
export function setKeyAclCheckGate(gate: () => boolean): void {
  keyAclCheckGate = gate;
}

/** Whether the check runs. A gate that throws (no database yet) = off. */
export function keyAclCheckOn(): boolean {
  try {
    return keyAclCheckGate() === true;
  } catch {
    return false;
  }
}
