import { execFileSync } from 'node:child_process';

/**
 * The emulators in what `adb devices` printed, by serial. Never a real phone
 * or tablet, which adb also lists, over Wi-Fi without anyone plugging it in:
 * these tools install, uninstall and tap, and that one is somebody's own.
 */
export const emulators = (listing) => listing.split('\n').map((line) => /^(emulator-\d+)\tdevice$/.exec(line.trimEnd())?.[1]).filter(Boolean);

/** The one emulator running; throws, saying what to do, when there is none or several. */
export function oneEmulator() {
  const found = emulators(execFileSync('adb', ['devices'], { encoding: 'utf8' }));
  if (found.length === 1) return found[0];
  throw new Error(found.length === 0
    ? 'no Android emulator is running (a real phone or tablet is never used): npx sabeel-ci emulator headless'
    : `more than one Android emulator is running: ${found.join(', ')}`);
}
