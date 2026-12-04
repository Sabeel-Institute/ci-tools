import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { versionCode, versionProblems } from '../lib/version.mjs';
import { accessToken, inEdit, playApi, readCredential } from './publish-play.mjs';

/**
 * Put a version testers already have on Google Play's production track.
 *
 *   sabeel-ci play-promote <X.Y.Z> --notes <file>            # checks, changes nothing
 *   sabeel-ci play-promote <X.Y.Z> --notes <file> --commit   # sends it to Play's review
 *
 * The version must be a completed release on the internal testing track:
 * production gets the very bundle testers ran, never a new upload. The notes
 * are what the store shows under "What's new", in en-US, at most 500
 * characters. The release goes out in full once Play's review passes.
 *
 * Without --commit the release is written into an edit, which Play validates
 * and the script then discards: every gate and the account's permission are
 * proved, and nothing changes. The key is the Play publishing service
 * account's JSON (~/keys/sabeel-play-publisher.json, or the path in PLAY_KEY),
 * never printed; on Play Console it needs "Release to production" for the app.
 */

const USAGE = 'usage: sabeel-ci play-promote <X.Y.Z> --notes <file> [--commit]';
export const NOTES_MAX = 500;

/** The command line as `{ version, notes, commit }`; throws the usage, or what is wrong, on anything else. */
export function parseArguments(args) {
  const rest = [...args];
  const commit = rest.includes('--commit');
  if (commit) rest.splice(rest.indexOf('--commit'), 1);
  const at = rest.indexOf('--notes');
  if (rest.length !== 3 || at !== 1) throw new Error(USAGE);
  const [version, , file] = rest;
  const problems = versionProblems(version);
  if (problems.length) throw new Error(`${version}: ${problems.join('; ')}\n${USAGE}`);
  let notes;
  try {
    notes = readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error(`cannot read the notes ${file}`);
  }
  if (!notes) throw new Error(`${file} is empty: the store shows the notes as "What's new"`);
  if (notes.length > NOTES_MAX) throw new Error(`${file} is ${notes.length} characters; Play takes ${NOTES_MAX}`);
  return { version, notes, commit };
}

/**
 * Writes `version`'s internal release onto production in one edit, has Play
 * validate it, and commits it only when `commit`; otherwise discards it.
 * Returns what production held before and what it would hold.
 */
export async function promote(api, { version, notes, commit }) {
  const code = String(versionCode(version));
  let before;
  let after;
  await inEdit(api, async (edit, done) => {
    const internal = await api.call('GET', `/edits/${edit}/tracks/internal`);
    const tested = (internal.releases ?? []).find((release) => release.status === 'completed' && (release.versionCodes ?? []).includes(code));
    if (!tested) {
      const held = (internal.releases ?? []).map((release) => `${release.name ?? '?'} (${(release.versionCodes ?? []).join(', ')}, ${release.status})`);
      throw new Error(`${version} (${code}) is not a completed release on internal testing, so testers have not had it.\n`
        + `Internal testing holds: ${held.join('; ') || 'nothing'}.`);
    }
    before = await api.call('GET', `/edits/${edit}/tracks/production`).catch((error) => {
      if (/HTTP 404/.test(error.message)) return { releases: [] };
      throw error;
    });
    const release = { name: tested.name ?? version, versionCodes: [code], status: 'completed', releaseNotes: [{ language: 'en-US', text: notes }] };
    after = await api.call('PUT', `/edits/${edit}/tracks/production`, { track: 'production', releases: [release] });
    await api.call('POST', `/edits/${edit}:validate`);
    if (commit) await done();
  });
  return { before: before.releases ?? [], after: after.releases ?? [] };
}

const describe = (releases) => releases.map((release) => `${release.name} (${(release.versionCodes ?? []).join(', ')}, ${release.status})`).join('; ') || 'nothing';

async function main(args) {
  let parsed;
  try {
    parsed = parseArguments(args);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const app = JSON.parse(readFileSync('app/app.json', 'utf8')).expo;
  const key = process.env.PLAY_KEY || join(homedir(), 'keys', 'sabeel-play-publisher.json');
  const api = playApi(await accessToken(readCredential(key)), app.android.package);
  const { before, after } = await promote(api, parsed);
  console.log(`package     ${app.android.package}`);
  console.log(`production  ${describe(before)}`);
  console.log(`becomes     ${describe(after)}`);
  console.log(parsed.commit
    ? `\n${parsed.version} is sent to production. It reaches the store once Play's review passes (Play Console, Publishing overview).`
    : '\nPlay validated the release; the edit was discarded and nothing changed. Run again with --commit to send it.');
  return 0;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`\nplay-promote: ${error.message}\n`);
    process.exitCode = 1;
  }
}
