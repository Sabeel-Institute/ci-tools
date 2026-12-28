import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const TABLET = 'adb-R0000000000-AbCdEf._adb-tls-connect._tcp';
const directories = [];
afterEach(() => directories.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A machine whose adb lists `serials`; adb and npx write down how they were called. */
function machine(...serials) {
  const root = mkdtempSync(join(tmpdir(), 'emulator-only-'));
  directories.push(root);
  mkdirSync(join(root, 'app'));
  const calls = join(root, 'calls');
  const stub = (name, body) => {
    writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root, name), 0o755);
  };
  stub('adb', `[ "$1" = devices ] && { printf 'List of devices attached\\n${serials.map((s) => `${s}\\tdevice\\n`).join('')}'; exit 0; }
echo "adb $*" >> "${calls}"
case "$*" in *"avd name") printf 'tb_emu\\r\\nOK\\r\\n' ;; *"cat "*) echo '<hierarchy><node text="Sign in" bounds="[0,0][10,20]"/></hierarchy>' ;; esac`);
  stub('npx', `echo "npx $* ANDROID_SERIAL=$ANDROID_SERIAL" >> "${calls}"`);
  return {
    run: (program, args, env = {}) => spawnSync(program, args, {
      cwd: root, encoding: 'utf8', env: { ...process.env, ANDROID_SERIAL: undefined, ADB: undefined, PATH: `${root}:${process.env.PATH}`, ...env },
    }),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
  };
}
const runAndroid = (m, ...args) => m.run(process.execPath, [file('scripts/run-android.mjs'), ...args]);
const avdUi = (m, args, env) => m.run('python3', [file('tools/avd-ui.py'), ...args], env);

describe('run-android', () => {
  it('names the emulator to Expo though a tablet is listed first', () => {
    const m = machine(TABLET, 'emulator-5554');
    expect(runAndroid(m, '--app-id', 'x.debug').status).toBe(0);
    expect(m.calls()).toEqual([
      'adb -s emulator-5554 emu avd name',
      'npx expo run:android --device tb_emu --app-id x.debug ANDROID_SERIAL=emulator-5554',
    ]);
  });

  it('runs nothing with only a real device there, with two emulators, or told which device', () => {
    for (const [m, args, said] of [
      [machine(TABLET), [], /no Android emulator is running/],
      [machine('emulator-5554', 'emulator-5556'), [], /more than one/],
      [machine('emulator-5554'), ['--device', 'Tablet'], /not yours to give/],
    ]) {
      const { status, stderr } = runAndroid(m, ...args);
      expect(status).not.toBe(0);
      expect(stderr).toMatch(said);
      expect(m.calls()).toEqual([]);
    }
  });
});

describe('avd-ui.py', () => {
  it('reads and taps the emulator beside a tablet', () => {
    const m = machine(TABLET, 'emulator-5554');
    expect(avdUi(m, ['tap', 'Sign in']).status).toBe(0);
    expect(m.calls().at(-1)).toBe('adb -s emulator-5554 shell input tap 5 10');
    expect(m.calls().every((call) => call.startsWith('adb -s emulator-5554 '))).toBe(true);
  });

  it('touches no real device, alone or named', () => {
    for (const [m, env] of [[machine(TABLET), {}], [machine(TABLET, 'emulator-5554'), { ANDROID_SERIAL: TABLET }]]) {
      expect(avdUi(m, ['texts'], env).status).toBe(3);
      expect(m.calls()).toEqual([]);
    }
  });
});

describe('native-e2e', () => {
  it('names the emulator to Maestro, which does not read ANDROID_SERIAL', () => {
    const runner = readFileSync(file('scripts/native-e2e.sh'), 'utf8');
    expect(runner).toMatch(/export ANDROID_SERIAL=\$devices\n\s+DEVICE=\$devices\n/);
    const maestro = runner.split('\n').filter((line) => /^\s*maestro .*(test|hierarchy)/.test(line));
    expect(maestro.length).toBeGreaterThan(1);
    for (const line of maestro) expect(line).toContain('${DEVICE:+--device "$DEVICE"}');
  });
});
