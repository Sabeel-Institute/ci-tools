import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The cache keys of the app's native builds: the Expo fingerprint of the
 * native inputs each platform's build compiles, per platform.
 *
 *   sabeel-ci native-fingerprint debug     # the debug apps native-build makes for the flows
 *   sabeel-ci native-fingerprint release   # the release builds ci-premerge compiles
 *   sabeel-ci native-fingerprint debug --key android   # that key alone (native-build's local reuse)
 *
 * Prints one key per platform and, in GitHub Actions, writes them to the
 * step's outputs as `android` and `ios`. A debug build loads its JavaScript
 * from Metro, so two commits with one fingerprint make the same debug app: the
 * Native workflow keeps it under the key and builds it only when the key is
 * new. A release build of a fingerprint that compiled once compiles again: the
 * Pre-merge workflow records the key when it compiled and leaves the native
 * half of a later commit with that key to the JavaScript check.
 *
 * The fingerprint is @expo/fingerprint's, from the app's own install, over
 * `app/` for one platform: app.json, `app/android/`, config plugins,
 * autolinking and the native code of every linked package. Two things it
 * cannot see are added: `app/Podfile.lock` for iOS, which pins the pods from
 * outside node_modules, and the recipe below. Runs after `npm ci`.
 *
 * It leaves out the version and the iOS build number (`SourceSkips`'
 * ExpoConfigVersions): a release writes nothing else, and a debug app loads
 * its JavaScript, the version label included, from Metro. A release's pull
 * request and its commit on main reuse the kept builds instead of compiling
 * each platform again for a number.
 */

/**
 * Raise one when native-build (debug) or ci-premerge's compile (release)
 * changes what it makes. 2: the Mac jobs moved to Xcode 27, so a kept iOS
 * build linked against the iOS 26 SDK is never reused.
 */
export const RECIPES = { debug: 2, release: 2 };
export const PLATFORMS = ['android', 'ios'];

/**
 * The fingerprint options for one kind of build on one platform; paths are
 * under app/. `skips` is @expo/fingerprint's SourceSkips.
 */
export function fingerprintOptions(kind, platform, skips) {
  if (!(kind in RECIPES)) throw new Error(`no build kind "${kind}"; the kinds are ${Object.keys(RECIPES).join(', ')}`);
  if (!PLATFORMS.includes(platform)) throw new Error(`no platform "${platform}"`);
  const extraSources = [{
    type: 'contents', id: 'ci-tools:recipe', contents: `${kind} ${platform} ${RECIPES[kind]}`, reasons: ['ci-tools recipe'],
  }];
  if (platform === 'ios') extraSources.push({ type: 'file', filePath: 'Podfile.lock', reasons: ['app/Podfile.lock'] });
  // Its default skip, and the versions.
  const sourceSkips = skips.PackageJsonAndroidAndIosScriptsIfNotContainRun | skips.ExpoConfigVersions;
  return { platforms: [platform], extraSources, sourceSkips, silent: true };
}

export const cacheKey = (kind, platform, hash) => `native-${kind}-${platform}-${hash}`;

async function main(args) {
  const [kind, flag, only] = args;
  const keyOnly = flag === '--key';
  if (!(kind in RECIPES) || !(args.length === 1 || (args.length === 3 && keyOnly && PLATFORMS.includes(only)))) {
    console.error(`usage: sabeel-ci native-fingerprint ${Object.keys(RECIPES).join('|')} [--key ${PLATFORMS.join('|')}]`);
    process.exit(2);
  }
  const { createFingerprintAsync, SourceSkips } = createRequire(resolve('app/package.json'))('@expo/fingerprint');
  for (const platform of keyOnly ? [only] : PLATFORMS) {
    const { hash, sources } = await createFingerprintAsync(resolve('app'), fingerprintOptions(kind, platform, SourceSkips));
    const key = cacheKey(kind, platform, hash);
    if (keyOnly) {
      console.log(key);
      continue;
    }
    console.log(`${platform}: ${key} (${sources.length} sources)`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${platform}=${key}\n`);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
