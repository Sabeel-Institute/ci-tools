import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The iOS SDK an app's executable was linked against, from its Mach-O
 * LC_BUILD_VERSION, and whether iOS will launch it.
 *
 *   node scripts/lib/ios-sdk.mjs <App.app>   # "26.5", or exit 1 with the reason it will not launch
 *
 * UIKit stops an app linked against the iOS 27 SDK at its first scene unless
 * it adopts the scene life cycle (UIApplicationSceneManifest in Info.plist):
 * `_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`, a crash
 * with no message. Linked against 26 it is a warning. The Mac jobs link
 * against the `xcode-27` image's Xcode; x86Sim on Linux against the SDK it
 * took from the Xcode.xip it was given. An Expo SDK 57 app adopts the scene
 * life cycle with expo-build-properties' `ios.enableSceneSupport`.
 */

const LC_BUILD_VERSION = 0x32;
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;

/** "major.minor" of the SDK in a Mach-O file's first slice. */
export function linkedSdk(file) {
  const bytes = readFileSync(file);
  let offset = 0;
  if (bytes.readUInt32BE(0) === FAT_MAGIC) offset = bytes.readUInt32BE(8 + 8);
  if (bytes.readUInt32LE(offset) !== MH_MAGIC_64) throw new Error(`${file} is not a 64-bit Mach-O executable`);
  const commands = bytes.readUInt32LE(offset + 16);
  let at = offset + 32;
  for (let i = 0; i < commands; i += 1) {
    const command = bytes.readUInt32LE(at);
    if (command === LC_BUILD_VERSION) {
      const sdk = bytes.readUInt32LE(at + 16);
      return `${sdk >>> 16}.${(sdk >>> 8) & 0xff}`;
    }
    at += bytes.readUInt32LE(at + 4);
  }
  throw new Error(`${file} names no SDK (no LC_BUILD_VERSION)`);
}

/** null when iOS launches the app, or why it will not. */
export function launchProblem(app) {
  const sdk = linkedSdk(join(app, basename(app, '.app')));
  const plist = readFileSync(join(app, 'Info.plist'));
  // The key's name is ASCII in an XML and in a binary plist alike.
  if (Number(sdk.split('.')[0]) >= 27 && !plist.includes('UIApplicationSceneManifest')) {
    return `${basename(app)} is linked against the iOS ${sdk} SDK and does not adopt the scene life cycle `
      + '(no UIApplicationSceneManifest in its Info.plist), so iOS stops it as it opens. '
      + 'Turn on expo-build-properties\' ios.enableSceneSupport in app/app.json (Expo SDK 57), then build again.';
  }
  return null;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [app] = process.argv.slice(2);
  if (!app) {
    console.error('usage: node ios-sdk.mjs <App.app>');
    process.exit(2);
  }
  const problem = launchProblem(app);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  console.log(linkedSdk(join(app, basename(app, '.app'))));
}
