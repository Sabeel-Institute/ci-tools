import { readFileSync, writeFileSync } from 'node:fs';
import { buildNumber, nextPatch } from '../lib/version.mjs';
import { DEPLOY_LOG } from './deploy-notes.mjs';
import { addEntry } from './release.mjs';

/**
 * Make the tree a build of the next patch version, for Apple's check only.
 *
 *   sabeel-ci next-patch
 *
 * The iOS workflow's check has App Store Connect validate a build and uploads
 * nothing. Apple refuses a version and build number it already holds, and main
 * carries the released ones; the next patch is what the next release would
 * carry, and a validation spends no number. This writes that version and its
 * iOS build number into app/app.json, and the deploy-log entry build-ios asks
 * for, saying the build is a check and never released. The workflow commits
 * it on the runner only. Prints the version written.
 */

if (process.argv.length > 2) {
  console.error('usage: sabeel-ci next-patch');
  process.exit(2);
}
const path = 'app/app.json';
const manifest = JSON.parse(readFileSync(path, 'utf8'));
const version = nextPatch(manifest.expo.version);
manifest.expo.version = version;
if (manifest.expo.ios) manifest.expo.ios.buildNumber = buildNumber(version);
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
const today = new Date().toISOString().slice(0, 10);
writeFileSync(DEPLOY_LOG, addEntry(readFileSync(DEPLOY_LOG, 'utf8'),
  `### ${today} — Apple's check of the iPhone build, never released — v${version}\n\nBuilt on a runner for App Store Connect to validate; nothing was uploaded.`));
console.log(version);
