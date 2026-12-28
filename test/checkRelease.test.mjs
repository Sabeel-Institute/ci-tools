import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootAvd, buildLabel, crashLines, devRowShown, labelProblem, screenTexts, texts } from '../scripts/check-release.mjs';
import { emulators } from '../scripts/lib/emulator-only.mjs';
import { renderAll } from '../scripts/workflows.mjs';
import full from './fixtures/full.json' with { type: 'json' };

const workflow = renderAll(full).get('android.yml');
const sha = 'f66ae31c8d1fb8099fa9e351cc925dca631ace2d';

describe('the release build check', () => {
  it('sees emulators only: it uninstalls the app, and adb finds real tablets over Wi-Fi', () => {
    const tablet = 'adb-R0000000000-AbCdEf._adb-tls-connect._tcp\tdevice';
    expect(emulators(`List of devices attached\n${tablet}\nR5CT0000000\tdevice\n`)).toEqual([]);
    expect(emulators(`List of devices attached\n${tablet}\nemulator-5554\tdevice\r\nemulator-5556\toffline\n`)).toEqual(['emulator-5554']);
  });

  it('reads the build label from the sign-in screen', () => {
    expect(buildLabel(['Sign in with Google', 'v0.2.1 · f66ae31'])).toEqual({ version: '0.2.1', commit: 'f66ae31', dirty: false });
    expect(buildLabel(['v0.29.1 · ba63147+'])).toEqual({ version: '0.29.1', commit: 'ba63147', dirty: true });
    expect(buildLabel(['Sabeel Institute LMS · v0.2.0 · dev'])).toBeNull();
    expect(buildLabel(['Sign in with Google'])).toBeNull();
  });

  it('accepts only this version, this commit and a clean tree', () => {
    expect(labelProblem({ version: '0.2.1', commit: 'f66ae31', dirty: false }, '0.2.1', sha)).toBeNull();
    expect(labelProblem({ version: '0.2.0', commit: 'f66ae31', dirty: false }, '0.2.1', sha)).toMatch(/v0\.2\.0/);
    expect(labelProblem({ version: '0.2.1', commit: '7f1f5f5', dirty: false }, '0.2.1', sha)).toMatch(/7f1f5f5/);
    expect(labelProblem({ version: '0.2.1', commit: 'f66ae31', dirty: true }, '0.2.1', sha)).toMatch(/uncommitted/);
    expect(labelProblem(null, '0.2.1', sha)).toMatch(/no build label/);
  });

  it("sees each app's emulator-only sign-in row, and nothing else", () => {
    for (const row of ['Emulator sign-in (dev only)', 'Dev sign-in (emulator only)', 'Dev (emulator) sign-in', 'Dev: sign in']) {
      expect(devRowShown(['Sign in with Google', row]), row).toBe(true);
    }
    expect(devRowShown([
      'Sign in with Google', 'Sign in with email', 'Email me a password link',
      'Staff: sign in with your Sabeel Google account. An admin approves new accounts.',
      'New accounts need an administrator’s approval before you can use the boards.',
    ])).toBe(false);
  });

  it("finds this app's crashes and hangs in the device log, and no other app's", () => {
    const pkg = 'com.sabeelinstitute.kanban';
    const log = [
      '10-21 07:46:48.304  6122  6122 F DEBUG   : pid: 5981, tid: 6082, name: mqt_v_js  >>> com.sabeelinstitute.kanban <<<',
      '10-21 07:50:01.000  7001  7001 E AndroidRuntime: Process: com.sabeelinstitute.kanban, PID: 7001',
      '10-21 07:51:00.000   500   600 E ActivityManager: ANR in com.sabeelinstitute.kanban (com.sabeelinstitute.kanban/.MainActivity)',
      '10-21 07:52:00.000  7101  7101 E AndroidRuntime: Process: com.sabeelinstitute.kanban.debug, PID: 7101',
      '10-21 07:53:00.000  6122  6122 F DEBUG   : pid: 1, tid: 2, name: x  >>> com.google.android.gms <<<',
      '10-21 07:54:00.000  7001  7001 I ReactNativeJS: Running "main"',
    ].join('\n');
    expect(crashLines(log, pkg)).toHaveLength(3);
    expect(crashLines(log, 'com.sabeelinstitute.lms')).toEqual([]);
  });

  it('reads texts and content descriptions out of a uiautomator dump', () => {
    const xml = '<hierarchy><node text="Sign in with Google" content-desc="" /><node text="" content-desc="Privacy policy" />'
      + '<node text="Arabic I &amp; Qur&#10;anic" /><node text="a literal &amp;lt;" /></hierarchy>';
    expect(screenTexts(xml)).toEqual(['Sign in with Google', 'Privacy policy', 'Arabic I & Qur\nanic', 'a literal &lt;']);
  });
});

describe('reading the screen', () => {
  const savedPath = process.env.PATH;
  const made = [];
  afterEach(() => {
    for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
    process.env.PATH = savedPath;
  });

  /** An adb whose `uiautomator dump` exits 0 and whose `cat` prints `dump`, or fails as a missing file does. */
  function fakeAdb(dump) {
    const directory = mkdtempSync(join(tmpdir(), 'ci-tools-dump-'));
    made.push(directory);
    const cat = dump === null
      ? 'echo "cat: /sdcard/check-release.xml: No such file or directory" >&2; exit 1'
      : `printf '%s' '${dump}'`;
    writeFileSync(join(directory, 'adb'), [
      '#!/bin/sh',
      'case "$2" in',
      '  uiautomator) echo "ERROR: could not get idle state."; exit 0 ;;',
      `  cat) ${cat} ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(join(directory, 'adb'), 0o755);
    process.env.PATH = `${directory}:${savedPath}`;
  }

  it('answers null, to poll again, when uiautomator exits 0 but wrote no dump', () => {
    fakeAdb(null);
    expect(texts()).toBeNull();
  });

  it('reads the texts of a dump that was written', () => {
    fakeAdb('<hierarchy><node text="Sign in with Google" /></hierarchy>');
    expect(texts()).toEqual(['Sign in with Google']);
  });
});

describe('booting the AVD when no device is attached', () => {
  const saved = { PATH: process.env.PATH, CI_TOOLS: process.env.CI_TOOLS };
  const made = [];
  afterEach(() => {
    for (const directory of made.splice(0)) {
      const pidfile = join(directory, 'emulator.pid');
      if (existsSync(pidfile)) {
        try {
          process.kill(Number(readFileSync(pidfile, 'utf8')), 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      rmSync(directory, { recursive: true, force: true });
    }
    process.env.PATH = saved.PATH;
    if (saved.CI_TOOLS === undefined) delete process.env.CI_TOOLS;
    else process.env.CI_TOOLS = saved.CI_TOOLS;
  });

  /** CI_TOOLS whose `emulator.sh headless` runs `body`; an adb that lists a device once `attached` exists. */
  function fakes(body) {
    const directory = mkdtempSync(join(tmpdir(), 'ci-tools-boot-'));
    made.push(directory);
    const attached = join(directory, 'attached');
    mkdirSync(join(directory, 'scripts'));
    writeFileSync(join(directory, 'scripts', 'emulator.sh'), `echo $$ >"${join(directory, 'emulator.pid')}"\n${body.replaceAll('ATTACHED', attached)}\n`);
    writeFileSync(join(directory, 'adb'), `#!/bin/sh\necho "List of devices attached"\n[ -f "${attached}" ] && printf 'emulator-5554\\tdevice\\n'\nexit 0\n`);
    chmodSync(join(directory, 'adb'), 0o755);
    process.env.CI_TOOLS = directory;
    process.env.PATH = `${directory}:${saved.PATH}`;
    return join(directory, 'emulator.log');
  }

  it('boots it with sabeel-ci emulator headless and returns once adb sees it', async () => {
    const log = fakes('echo "booting $*"; : >ATTACHED; exec sleep 30');
    await bootAvd(log, { timeout: 5000, poll: 50 });
    expect(readFileSync(log, 'utf8')).toBe('booting headless\n');
  });

  it('fails at once, with its words, when the emulator command exits', async () => {
    const log = fakes('echo "tb_emu is already running: pid 4242" >&2; exit 1');
    await expect(bootAvd(log, { timeout: 5000, poll: 50 })).rejects.toThrow(/emulator headless exited \(1\) before a device attached:\n {4}tb_emu is already running: pid 4242/);
  });

  it('gives up after its timeout rather than waiting for ever', async () => {
    const log = fakes('exec sleep 30');
    await expect(bootAvd(log, { timeout: 300, poll: 50 })).rejects.toThrow(/No device attached 0\.005 minutes after booting the AVD; see .*emulator\.log/);
  });

  it('runs only through sabeel-ci, which names the package', async () => {
    delete process.env.CI_TOOLS;
    await expect(bootAvd('/dev/null')).rejects.toThrow(/CI_TOOLS is not set/);
  });
});

describe('the Android workflow', () => {
  it('checks the bundle it built on an emulator, so a failed check fails the run Publish Android needs', () => {
    expect(workflow).toMatch(/\n {2}device-check:\n {4}needs: build\n/);
    expect(workflow).toContain('name: android-aab-${{ github.sha }}\n          path: ${{ runner.temp }}/android-artifact');
    expect(workflow).toContain('run: sabeel-ci ci-avd');
    expect(workflow).toContain('sabeel-ci check-release "$RUNNER_TEMP/android-artifact/app-release.aab" --commit "$GITHUB_SHA"');
  });
});
