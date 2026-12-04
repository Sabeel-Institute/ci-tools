import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Whether a pull request changes documentation alone, and whether it is a
 * release's own: documentation and the version.
 *
 *   sabeel-ci docs-only
 *
 * Prints the answers and, in GitHub Actions, writes `docs-only=true|false`
 * and `release-only=true|false` to the step's outputs. The CI, Native and Pre-merge workflows skip the jobs a
 * document cannot affect when it is true, and their gates accept those jobs
 * skipped then and only then. CI's quality job runs either way: its lint reads
 * every Markdown file, and unit tests read the user manual.
 *
 * Documentation is a Markdown or reStructuredText file anywhere, or any file
 * under docs/. The files are those the pull request's merge commit (the one
 * `actions/checkout` checks out, fetched with its parents: `fetch-depth: 2`)
 * changes on its first parent, the tip of the base branch. A rename counts as
 * the file deleted as well as the file added. Anything but a pull request, and
 * a pull request that changes nothing, is not documentation alone: main's
 * pushes run every job.
 *
 * RELEASE-ONLY is what `sabeel-ci release` opens: documentation (the deploy
 * log, the manual and its PDF) and `app/app.json` changed in its version and
 * iOS build number alone. The Native workflow skips the flows on such a pull
 * request: they ran on the code it releases, and the native fingerprint
 * leaves the version out, so the release commit's flows on main, which
 * `release --ship` waits for, run on the same kept builds. A documentation-
 * only pull request is not release-only.
 */

export const DOCUMENTATION = /^docs\/|\.(md|rst)$/;

/** Whether `files`, the paths a change touches, are all documentation (and there is at least one). */
export const documentationOnly = (files) => files.length > 0 && files.every((file) => DOCUMENTATION.test(file));

const git = (args) => execFileSync('git', args, { encoding: 'utf8' });

/** The fields of app.json's expo object a release writes. */
const VERSION_FIELDS = [['version'], ['ios', 'buildNumber'], ['android', 'versionCode']];

/** `config` (app.json's text) without the fields a release writes; null when it is not JSON with an expo object. */
function withoutVersions(text) {
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return null;
  }
  if (!config?.expo || typeof config.expo !== 'object') return null;
  for (const path of VERSION_FIELDS) {
    const holder = path.slice(0, -1).reduce((at, key) => at?.[key], config.expo);
    if (holder && typeof holder === 'object') delete holder[path.at(-1)];
  }
  return JSON.stringify(config);
}

/**
 * Whether `files` are a release's own: documentation and app/app.json, whose
 * text before and after (`appJson`, as `[before, after]`) differs in the
 * version fields alone. Documentation alone is not a release.
 */
export function releaseOnly(files, appJson) {
  if (!files.includes('app/app.json') || !files.every((file) => file === 'app/app.json' || DOCUMENTATION.test(file))) return false;
  const [before, after] = appJson.map(withoutVersions);
  return before !== null && before === after;
}

/** The paths the merge commit at HEAD changes on its first parent. */
export function mergedFiles() {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ').slice(1);
  if (parents.length !== 2) {
    throw new Error(`HEAD has ${parents.length} parent(s), not the two of a pull request's merge commit; check it out with fetch-depth: 2`);
  }
  return git(['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD']).split('\0').filter(Boolean);
}

function main(args) {
  if (args.length) {
    console.error('usage: sabeel-ci docs-only');
    process.exit(2);
  }
  const event = process.env.GITHUB_EVENT_NAME;
  let answer = false;
  let release = false;
  if (event === 'pull_request') {
    const files = mergedFiles();
    answer = documentationOnly(files);
    if (files.includes('app/app.json')) {
      const at = (ref) => {
        try {
          return git(['show', `${ref}:app/app.json`]);
        } catch {
          return '';
        }
      };
      release = releaseOnly(files, [at('HEAD^1'), at('HEAD')]);
    }
    const shown = files.slice(0, 20).join(', ') + (files.length > 20 ? `, and ${files.length - 20} more` : '');
    console.log(`${files.length} file(s) changed: ${shown}`);
  } else {
    console.log(`a ${event ?? 'local'} run, not a pull request`);
  }
  console.log(`docs-only: ${answer}`);
  console.log(`release-only: ${release}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `docs-only=${answer}\nrelease-only=${release}\n`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`docs-only: ${error.message}`);
    process.exit(1);
  }
}
