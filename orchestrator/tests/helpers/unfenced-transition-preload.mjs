/**
 * Test preload of the daemon suites (`timonTests.imports` in package.json).
 *
 * P16a-2: on a machine without a mission fence (a Linux CI runner), an
 * unattended launch waits. The suites about something else than the fence
 * launch their missions the way a Windows machine does under the `warn`
 * transition: labelled UNFENCED. The suites about the fence pin `platform` or
 * the Windows mode, or configure `TIMON_WINDOWS_UNATTENDED=block`, and see the
 * real rule (`launch-gate.ts`, `decideLaunchHere`).
 *
 * A flag of this process, never a setting, config key or environment variable:
 * the packaged daemon never loads this file.
 */
globalThis[Symbol.for('timon.test.unattendedWithoutFence')] = true;

/**
 * L1 adaptive admission: the suites about something else than admission are
 * not deferred by the real RAM, CPU or commit load of the machine running the
 * suite (`admission.ts`). A suite that injects samples gets the real rule.
 */
globalThis[Symbol.for('timon.test.neutralAdmission')] = true;
