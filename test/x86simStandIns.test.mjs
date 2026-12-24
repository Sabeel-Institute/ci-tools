// The Mac commands Maestro calls, answered by x86Sim (scripts/lib/x86sim):
// called here as Maestro 2.11.0 calls them (LocalSimulatorUtils,
// XCRunnerCLIUtils), with x86sim a script that logs what it is asked.
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const standIns = fileURLToPath(new URL('../scripts/lib/x86sim', import.meta.url));
const fixtures = [];
afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** x86sim as a script answering with `body`, whose $1 is the command after `--phone <name>`. */
function machine(body = ':') {
  const bin = mkdtempSync(join(tmpdir(), 'stand-ins-'));
  fixtures.push(bin);
  writeFileSync(join(bin, 'x86sim'), `#!/usr/bin/env bash\necho "$*" >> "${bin}/calls.log"\n[ "$1" = --phone ] && shift 2\n${body}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${standIns}:${bin}:${process.env.PATH}` };
  return {
    bin,
    env,
    run: (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', env, ...options }),
    calls: () => (existsSync(join(bin, 'calls.log')) ? readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n') : []),
  };
}

describe('xcrun simctl on Linux', () => {
  it('lists the phone with every field Maestro needs, booted once its home screen shows', () => {
    const phone = (state, home) => JSON.stringify({ phones: [{ name: 'p', model: 'iPhone 17 Pro', os: 'iOS 27.2', installed: true, state, home, path: '/x' }] });
    const list = (state, home) => {
      const { run } = machine(`if [ "$1" = getenv ]; then echo UDID-1; else echo '${phone(state, home)}'; fi`);
      return JSON.parse(run('xcrun', ['simctl', 'list', '-j']).stdout);
    };
    const { devices, runtimes, devicetypes, pairs } = list('running', true);
    expect({ runtimes, devicetypes, pairs }).toEqual({ runtimes: [], devicetypes: [], pairs: {} });
    expect(devices['com.apple.CoreSimulator.SimRuntime.iOS-27-2']).toEqual([
      expect.objectContaining({ name: 'iPhone 17 Pro', udid: 'UDID-1', isAvailable: true, state: 'Booted' }),
    ]);
    expect(Object.values(list('running', false).devices)[0][0].state).toBe('Booting');
    expect(Object.values(list('off', false).devices)[0][0].state).toBe('Shutdown');
  });

  it("never shows Maestro the phone's own process numbers, which it would kill on this machine", () => {
    const { run } = machine(`printf 'arm64host: loaded\\nPID\\tStatus\\tLabel\\n4321\\t0\\tUIKitApplication:dev.mobile.maestro-driver-iosUITests.xctrunner[1868][rb-legacy]\\n-\\t0\\tcom.apple.homed\\n'`);
    const { stdout } = run('xcrun', ['simctl', 'spawn', 'UDID-1', 'launchctl', 'list']);
    expect(stdout.split('\n')[0]).toBe('PID\tStatus\tLabel');
    expect(stdout).toContain('dev.mobile.maestro-driver-iosUITests.xctrunner');
    expect(stdout).not.toMatch(/\d{3,}\t/);
  });

  it("puts a launch's options before the phone's app, and its arguments after", () => {
    const { run, calls } = machine();
    run('xcrun', ['simctl', 'launch', '--console', '--terminate-running-process', 'UDID-1', 'org.example', '-flag', 'yes']);
    run('xcrun', ['simctl', 'launch', 'UDID-1', 'org.example']);
    expect(calls()).toEqual(['--phone UDID-1 launch --console --terminate-running-process org.example -flag yes', '--phone UDID-1 launch org.example']);
  });

  it('records video without the flag x86sim does not take', () => {
    const { run, calls } = machine();
    run('xcrun', ['simctl', 'io', 'UDID-1', 'recordVideo', '--force', '--codec', 'h264', '/tmp/a b.mov']);
    expect(calls()).toEqual(['--phone UDID-1 io recordVideo --codec h264 /tmp/a b.mov']);
  });

  it("passes on x86sim's answer and its failure", () => {
    const { run } = machine('echo "found nothing to terminate" >&2; exit 3');
    expect(run('xcrun', ['simctl', 'terminate', 'UDID-1', 'org.example'])).toMatchObject({ status: 3, stderr: 'found nothing to terminate\n' });
  });

  it('boots nothing, and refuses what it does not know', () => {
    const off = machine('exit 1');
    expect(off.run('xcrun', ['simctl', 'bootstatus', 'UDID-1', '-b'])).toMatchObject({ status: 1, stderr: expect.stringContaining('iphone-linux start') });
    expect(off.calls().filter((c) => / (start|boot)/.test(c))).toEqual([]);
    expect(machine().run('xcrun', ['simctl', 'erase', 'UDID-1']).status).toBe(1);
    expect(machine().run('xcrun', ['devicectl', 'list']).status).toBe(1);
  });

  it('gives the installed apps as the JSON Maestro pipes through plutil', () => {
    const { run } = machine(`echo '{"schema":1,"apps":{"org.example":{"CFBundleName":"Example"}}}'`);
    const { stdout } = run('bash', ['-c', 'xcrun simctl listapps UDID-1 | plutil -convert json - -o -']);
    expect(JSON.parse(stdout)).toEqual({ 'org.example': { CFBundleName: 'Example' } });
  });
});

describe('applesimutils on Linux', () => {
  const set = (state, permissions) => {
    const m = machine(`[ "$1" = app-state ] && echo "org.example (Example): ${state}"; exit 0`);
    const { status } = m.run('applesimutils', ['--byId', 'UDID-1', '--bundle', 'org.example', '--setPermissions', permissions]);
    return { status, calls: m.calls().filter((c) => c.includes(' privacy ')) };
  };

  it('grants, refuses and resets what x86Sim has a switch for', () => {
    expect(set('not running', 'calendar=YES,faceid=YES,medialibrary=NO,photos=unset')).toEqual({
      status: 0,
      calls: ['--phone UDID-1 privacy grant calendar org.example', '--phone UDID-1 privacy revoke media-library org.example', '--phone UDID-1 privacy reset photos org.example'],
    });
  });

  it('leaves a running app alone: a change would end the app a flow is bringing back', () => {
    expect(set('running, pid 7948 suspended', 'photos=YES')).toEqual({ status: 0, calls: [] });
  });
});

describe('xcodebuild on Linux', () => {
  const xctestrun = (bin) => {
    const file = join(bin, 'driver.xctestrun');
    writeFileSync(file, '<key>PreferredScreenCaptureFormat</key>\n<string>screenRecording</string>\n<key>TestHostBundleIdentifier</key>\n<string>org.driver.xctrunner</string>\n');
    return file;
  };

  it('runs the driver until it is stopped, and stops it on the phone too', async () => {
    const m = machine('[ "$1" = test ] && exec sleep 60; exit 0');
    const file = xctestrun(m.bin);
    const child = spawn('xcodebuild', ['test-without-building', '-xctestrun', file, '-destination', 'id=UDID-1', '-derivedDataPath', m.bin], { env: m.env, stdio: 'ignore' });
    await expect.poll(m.calls).toContain(`--phone UDID-1 test --xctestrun ${file} --out ${m.bin}/x86sim --collect-test-diagnostics never`);
    expect(m.calls()).toHaveLength(1);
    child.kill('SIGTERM');
    await new Promise((done) => child.on('close', done));
    expect(m.calls()).toContain('--phone UDID-1 terminate org.driver.xctrunner');
    expect(readFileSync(file, 'utf8')).not.toContain('screenRecording');
  });

  it('refuses to build', () => {
    expect(machine().run('xcodebuild', ['build', '-scheme', 'x']).status).toBe(1);
  });
});
