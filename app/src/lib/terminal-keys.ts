/**
 * Keyboard chords the built-in terminal handles itself: a new line for a chat
 * program, copy and paste. In a shell Ctrl+C is SIGINT, so copying needs another
 * chord, and each OS has its own habit:
 * Cmd+C / Cmd+V on macOS, Ctrl+Shift+C / Ctrl+Shift+V on Linux and Windows,
 * plus Ctrl+C on a selection on Windows (as in Windows Terminal). A chat
 * program also takes Ctrl+V as paste outside macOS: xterm would send ^V and
 * cancel the browser's paste, so nothing seemed to happen.
 */

export type TerminalPlatform = 'mac' | 'windows' | 'other';

export type TerminalClipboardAction = 'copy' | 'paste';

export type TerminalKeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>;

/** What Alt+Enter sends. Chat programs in a terminal read it as a new line in the message. */
export const TERMINAL_NEWLINE_SEQUENCE = '\x1b\r';

type NavigatorLike = { platform?: string; userAgentData?: { platform?: string } };

export function detectTerminalPlatform(nav: NavigatorLike | undefined = typeof navigator === 'undefined' ? undefined : navigator): TerminalPlatform {
  const name = (nav?.userAgentData?.platform || nav?.platform || '').toLowerCase();
  // iPadOS and iOS hardware keyboards use Cmd too.
  if (name.startsWith('mac') || name.startsWith('iphone') || name.startsWith('ipad') || name === 'ios') return 'mac';
  if (name.startsWith('win')) return 'windows';
  return 'other';
}

/**
 * The letter of the key, whatever the layout: `key` on a latin layout (an
 * upper-case one with Shift), the physical key on another (Cyrillic, Greek…),
 * where `key` holds a letter the shortcut does not name.
 */
function letterOf(event: TerminalKeyEvent): string | null {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
  const physical = /^Key([A-Z])$/.exec(event.code);
  return physical ? physical[1]!.toLowerCase() : null;
}

/**
 * The clipboard action a key chord stands for in the terminal, or null when
 * it is an ordinary key for the shell. Ctrl+C without a selection stays
 * SIGINT everywhere, and Ctrl+V stays ^V unless `ctrlVPastes`.
 */
export function terminalClipboardAction(event: TerminalKeyEvent, platform: TerminalPlatform, hasSelection: boolean, ctrlVPastes = false): TerminalClipboardAction | null {
  if (event.altKey) return null;
  const letter = letterOf(event);
  if (letter !== 'c' && letter !== 'v') return null;
  if (platform === 'mac') {
    if (!event.metaKey || event.ctrlKey || event.shiftKey) return null;
    if (letter === 'v') return 'paste';
    return hasSelection ? 'copy' : null;
  }
  if (!event.ctrlKey || event.metaKey) return null;
  if (event.shiftKey) return letter === 'c' ? 'copy' : 'paste';
  if (letter === 'v') return ctrlVPastes ? 'paste' : null;
  if (platform === 'windows' && hasSelection) return 'copy';
  return null;
}

/**
 * Shift+Enter alone. A terminal sends the same byte for it as for Enter, so a
 * chat program would send the message where every message box starts a new line.
 */
export function isTerminalNewlineChord(event: TerminalKeyEvent): boolean {
  return event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}
