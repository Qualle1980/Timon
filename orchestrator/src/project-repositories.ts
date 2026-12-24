/**
 * The git repositories behind registered projects. A project's folder is usually the repository, but
 * some only hold it: `shop/` with a repository in `shop/Backend`. The evening steps look at each of
 * those, or work in them would count as "no repository" and never be copied.
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type ProjectRepository = {
  /** What is shown and what a copy is named after: the slug, with the folder for a repository below the project's. */
  slug: string;
  project: string;
  cwd: string;
};

const isRepository = (dir: string): boolean => existsSync(join(dir, '.git'));

function insideRepository(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (isRepository(at)) return true;
    if (dirname(at) === at) return false;
  }
}

/** The repositories directly below a folder that is in none itself; links are not followed. */
function repositoriesBelow(dir: string): string[] {
  try {
    if (insideRepository(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isRepository(join(dir, e.name)))
      .map((e) => e.name).sort();
  } catch {
    return [];
  }
}

export function projectRepositories(projects: ReadonlyArray<{ slug: string; cwd: string }>): ProjectRepository[] {
  return projects.flatMap(({ slug, cwd }) => {
    const below = repositoriesBelow(cwd);
    return below.length === 0
      ? [{ slug, project: slug, cwd }]
      : below.map((name) => ({
        slug: `${slug}/${name}`, // portability: a name to show, never opened as a path
        project: slug, cwd: join(cwd, name),
      }));
  });
}
