import { execFileSync, spawnSync } from 'node:child_process';
import { oneEmulator } from './lib/emulator-only.mjs';

/**
 * `expo run:android` on the emulator, never on a real device.
 *
 *   sabeel-ci run-android [expo run:android's options]
 *
 * Without --device, Expo installs on the first device adb lists, and adb lists
 * a tablet it found over Wi-Fi before the emulator. Expo's --device takes the
 * AVD's name, so that is what it is given.
 */
const args = process.argv.slice(2);
if (args.some((arg) => /^(-d|--device)(=|$)/.test(arg))) {
  console.error('run-android: --device is not yours to give: it runs on the one emulator, never a real device');
  process.exit(2);
}
let serial;
try {
  serial = oneEmulator();
} catch (error) {
  console.error(`run-android: ${error.message}`);
  process.exit(1);
}
const name = execFileSync('adb', ['-s', serial, 'emu', 'avd', 'name'], { encoding: 'utf8' }).split('\n')[0].trim();
const { status } = spawnSync('npx', ['expo', 'run:android', '--device', name, ...args], {
  cwd: 'app', stdio: 'inherit', env: { ...process.env, ANDROID_SERIAL: serial },
});
process.exit(status ?? 1);
