/**
 * The version of a Claude model, read from the slug a runtime reports (`claude-opus-5-6` → `Opus 5.6`).
 * No list of models: the family and the numbers come from the slug itself.
 */
const VERSIONED_SLUG = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/;

function versionOf(slug: string): { family: string; name: string } | null {
  const [, family, major, minor] = VERSIONED_SLUG.exec(slug) ?? [];
  if (!family || !major) return null;
  return { family, name: `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}` };
}

/** `Opus 5.6`, or null when the slug names no version. */
export function modelVersionName(slug: string): string | null {
  return versionOf(slug)?.name ?? null;
}

/**
 * The composer chip: the version of whatever answered since the selection, also when that is another
 * model than the selected one (a fallback). `short` while nothing was reported or it names no version.
 */
export function chipModelName(reported: string | null | undefined, short: string): string {
  return (reported ? modelVersionName(reported) : null) ?? short;
}

/**
 * What a menu row says for the selected model once a runtime has reported the one behind it:
 * `opus` selected, `claude-opus-5-6` reported → `Opus 5.6`. Null when nothing was reported yet or the
 * report is of another model (a switch not yet answered): the short name stays then.
 */
export function reportedModelName(selected: string, reported: string | null | undefined): string | null {
  const version = reported ? versionOf(reported) : null;
  if (!version) return null;
  const alias = selected.replace(/\[\w+\]$/, '');
  return alias === version.family || versionOf(selected)?.name === version.name ? version.name : null;
}

/**
 * The reported model after an answer of the main thread named `answered`. The start report is kept when
 * both name the same version (it may carry a window suffix the answer lacks).
 */
export function answeredModel(current: string | null, answered: string): string | null {
  const version = versionOf(answered);
  if (!version) return current;
  return current && versionOf(current)?.name === version.name ? current : answered;
}
