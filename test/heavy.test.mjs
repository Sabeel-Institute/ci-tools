import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tools = fileURLToPath(new URL('..', import.meta.url));
const heavy = join(tools, 'scripts/lib/heavy.sh');
const fixtures = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const qemu = (pid, ...args) => `${pid} qemu-system-x86 /sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless ${args.join(' ')}\n`;
const earlyoom = '3 earlyoom /usr/bin/earlyoom -m 3 --prefer ^(qemu-system-x86|node|java)$\n';
const GiB = 1073741824;

/**
 * A machine: `ps` answers from a file (pid, program, command line), a cgroup
 * tree stands in for /sys/fs/cgroup, and `emulator` and `uv` log their calls
 * instead of running.
 */
function machine({ ps = earlyoom, phone } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'heavy-'));
  fixtures.push(home);
  const bin = join(home, 'bin');
  const sdk = join(home, 'sdk');
  mkdirSync(bin);
  mkdirSync(join(sdk, 'emulator'), { recursive: true });
  const stub = (path, body) => {
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const calls = join(home, 'calls.log');
  writeFileSync(join(home, 'ps'), ps);
  stub(join(bin, 'ps'), `cat "${home}/ps"`);
  stub(join(bin, 'uv'), `echo "uv $*" >> "${calls}"`);
  writeFileSync(join(home, 'adb-devices'), 'List of devices attached\n');
  stub(join(bin, 'adb'), `[ "$1" = devices ] && { cat "${home}/adb-devices"; exit 0; }\necho "adb $*" >> "${calls}"`);
  stub(join(sdk, 'emulator', 'emulator'), `[ "$1" = -accel-check ] && { echo "accel: 0"; exit 0; }\necho "emulator $*" >> "${calls}"`);
  const cgroups = join(home, 'cgroup');
  if (phone !== undefined) {
    const slice = join(cgroups, 'user.slice/user-1001.slice/user@1001.service/x86sim.slice');
    mkdirSync(slice, { recursive: true });
    writeFileSync(join(slice, 'cgroup.events'), `populated ${phone.populated ? 1 : 0}\nfrozen 0\n`);
    writeFileSync(join(slice, 'memory.current'), `${phone.bytes}\n`);
  } else mkdirSync(cgroups);
  stub(join(bin, 'ss'), 'exit 0');
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, ANDROID_HOME: sdk, CGROUP_ROOT: cgroups, CI_TOOLS: tools, HEAVY_LOCK: join(home, 'start.lock'), HEAVY_SHOW_S: '0' };
  const run = (program, args, cwd = home) => {
    const result = spawnSync(program, args, { encoding: 'utf8', env, cwd });
    return { ...result, text: result.stdout + result.stderr };
  };
  return {
    home,
    env,
    run,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    heavy: (...args) => run('bash', [heavy, ...args]),
    emulator: (...args) => run('bash', [join(tools, 'scripts/emulator.sh'), ...args]),
  };
}

describe('heavy.sh', () => {
  it('names an Android emulator by its program, with its AVD and whether it is read-only', () => {
    const m = machine({ ps: earlyoom + qemu(7, '-avd', 'tb_emu', '-no-window') + qemu(9, '-avd', 'tb_emu', '-read-only') });
    expect(m.heavy().stdout).toBe('android 7 tb_emu rw\nandroid 9 tb_emu ro\n');
  });

  it('ignores a virtual machine that is no phone', () => {
    const vm = '8 qemu-system-x86 qemu-system-x86_64 -enable-kvm -m 1024 -display none -drive file=disk.qcow2,if=virtio\n';
    expect(machine({ ps: vm }).heavy('--describe').stdout).not.toMatch(/Android/);
    expect(machine({ ps: vm + qemu(7, '-avd', 'tb_emu') }).heavy('--describe').stdout).toMatch(/Android/);
  });

  it('ignores earlyoom, whose command line names qemu, java and node', () => {
    expect(machine().heavy().stdout).toBe('');
  });

  it('names the Firestore emulator and the films narration by their programs', () => {
    const ps = [
      '11 java java -jar /home/x/.cache/firebase/emulators/cloud-firestore-emulator-v1.19.jar --port 61300',
      '12 python3 /home/x/.cache/uv/python3 /tools/lib/films/tts.py --model 1.7B',
      '13 python3 python3 scripts/tutorials/asr_check.py --lines l.json',
      '14 python3 python3 other.py --name tts.py.bak',
      '15 bash bash -c echo lib/films/tts.py',
    ].join('\n');
    expect(machine({ ps }).heavy().stdout).toBe('firebase 11\nnarration 12\nnarration 13\n');
  });

  it("counts a phone, booting or up, whenever x86Sim's slice holds processes", () => {
    expect(machine({ phone: { populated: true, bytes: 6 * GiB } }).heavy().stdout).toMatch(/^iphone .*user@1001\.service\/x86sim\.slice\n$/);
    expect(machine({ phone: { populated: true, bytes: 5e6 } }).heavy().stdout).toMatch(/^iphone /);
    expect(machine({ phone: { populated: false, bytes: 6 * GiB } }).heavy().stdout).toBe('');
    expect(machine({ phone: { populated: true, bytes: 6 * GiB } }).heavy('--describe').stdout).toMatch(/^an iPhone simulator in (user 1001|\S+)'s session$/m);
  });

  it('lets a phone start beside Firebase and a Gradle daemon, and the narration beside neither', () => {
    const ps = [
      '11 java java -jar /home/x/.cache/firebase/emulators/cloud-firestore-emulator-v1.19.jar --port 61300',
      '21 java java -cp gradle-launcher.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.1',
    ].join('\n') + '\n';
    const m = machine({ ps });
    expect(m.heavy().stdout).toBe('firebase 11\ngradle 21\n');
    expect(m.heavy('--blockers', 'android').stdout).toBe('');
    expect(m.heavy('--blockers', 'iphone').stdout).toBe('');
    expect(m.heavy('--blockers', 'narration').stdout).toMatch(/^Firebase emulators: pid 11/);
    const phones = machine({ ps: qemu(7, '-avd', 'tb_emu'), phone: { populated: true, bytes: GiB } });
    for (const kind of ['android', 'iphone', 'narration']) expect(phones.heavy('--blockers', kind).stdout.split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('keeps a second start waiting while the first holds the start lock', () => {
    const m = machine();
    const lock = `. ${heavy}; heavy_lock; date +%s.%N; sleep 1`;
    const both = m.run('bash', ['-c', `(bash -c '${lock}') & sleep 0.2; bash -c '. ${heavy}; heavy_lock; date +%s.%N'; wait`]);
    const [first, second] = both.stdout.trim().split('\n').map(Number);
    expect(second - first).toBeGreaterThan(0.9);
  });

  it('--claim refuses what the table forbids, and takes the override', () => {
    const m = machine({ ps: qemu(7, '-avd', 'tb_emu') });
    const refused = m.heavy('--claim', 'narration');
    expect(refused.status).toBe(1);
    expect(refused.text).toContain('an Android emulator (tb_emu rw): pid 7');
    expect(refused.text).toContain('sabeel-ci machine');
    const allowed = m.heavy('--claim', 'narration', '--user-override');
    expect(allowed.status).toBe(0);
    expect(allowed.text).toContain('--user-override: starting beside an Android emulator');
  });

  it('describes each line for a person with --describe', () => {
    const text = machine({ ps: qemu(7, '-avd', 'tb_emu') }).heavy('--describe').stdout;
    expect(text).toContain('an Android emulator (tb_emu rw): pid 7');
  });
});

describe('emulator headless and window', () => {
  it('boot the AVD when nothing else runs', () => {
    const m = machine();
    expect(m.emulator('headless').status).toBe(0);
    expect(m.calls()).toEqual([expect.stringMatching(/^emulator -avd tb_emu -no-window .*-no-snapshot$/)]);
  });

  it('refuse beside any Android emulator, and say how to override', () => {
    const m = machine({ ps: qemu(7, '-avd', 'other_avd') });
    const result = m.emulator('headless');
    expect(result.status).toBe(1);
    expect(result.text).toContain('an Android emulator (other_avd rw): pid 7');
    expect(result.text).toContain('--user-override');
    expect(m.calls()).toEqual([]);
  });

  it('refuse beside an iPhone simulator or the narration, but not beside Firebase emulators', () => {
    expect(machine({ phone: { populated: true, bytes: 6 * GiB } }).emulator('window').status).toBe(1);
    expect(machine({ ps: '12 python3 python3 /tools/lib/films/tts.py\n' }).emulator('headless').status).toBe(1);
    expect(machine({ ps: '11 java java -jar cloud-firestore-emulator-v1.19.jar\n' }).emulator('headless').status).toBe(0);
  });

  it('boot beside another AVD with --user-override', () => {
    const m = machine({ ps: qemu(7, '-avd', 'other_avd') });
    expect(m.emulator('headless', '--user-override').status).toBe(0);
    expect(m.calls()).toHaveLength(1);
  });

  it('boot a second copy of the AVD only when every copy is read-only', () => {
    const writable = machine({ ps: qemu(7, '-avd', 'tb_emu') });
    const refused = writable.emulator('headless', '--user-override', '--read-only');
    expect(refused.status).toBe(1);
    expect(refused.text).toContain('every copy is --read-only');
    expect(writable.calls()).toEqual([]);

    expect(machine({ ps: qemu(7, '-avd', 'tb_emu', '-read-only') }).emulator('headless', '--user-override').status).toBe(1);

    const readOnly = machine({ ps: qemu(7, '-avd', 'tb_emu', '-read-only') });
    expect(readOnly.emulator('headless', '--user-override', '--read-only').status).toBe(0);
    expect(readOnly.calls()).toEqual([expect.stringContaining('-no-snapshot -read-only')]);
  });

  it('reject an unknown flag', () => {
    expect(machine().emulator('headless', '--force').status).toBe(2);
  });
});

describe('emulator kill and shot', () => {
  const attached = (m, ...serials) => writeFileSync(join(m.home, 'adb-devices'), `List of devices attached\n${serials.map((s) => `${s}\tdevice\n`).join('')}`);

  it('act on the one emulator running', () => {
    const m = machine();
    attached(m, 'emulator-5556');
    expect(m.emulator('kill').status).toBe(0);
    expect(m.calls()).toEqual(['adb -s emulator-5556 emu kill']);
  });

  it('refuse to guess between two, and name their serials', () => {
    const m = machine();
    attached(m, 'emulator-5554', 'emulator-5556');
    for (const args of [['kill'], ['shot', 'home']]) {
      const result = m.emulator(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('emulator-5554 emulator-5556');
    }
    expect(m.calls()).toEqual([]);
    expect(m.emulator('kill', 'emulator-5556').status).toBe(0);
    expect(m.calls()).toEqual(['adb -s emulator-5556 emu kill']);
  });

  it('say when none is attached', () => {
    expect(machine().emulator('kill').stderr).toContain('No emulator is attached');
  });
});

describe('films tts and asr', () => {
  /** An app whose films module holds only the scripts: enough for the narration. */
  function app(m, films = { module: 'films/films.mjs' }) {
    const root = join(m.home, 'app');
    mkdirSync(join(root, 'films'), { recursive: true });
    const config = JSON.parse(readFileSync(new URL('./fixtures/minimal.json', import.meta.url), 'utf8'));
    writeFileSync(join(root, 'ci-tools.json'), JSON.stringify({ ...config, films }));
    writeFileSync(join(root, 'films/films.mjs'), "export default { films: [{ id: 'a', steps: [{ say: 'Hello.' }] }] };\n");
    return (...args) => m.run(process.execPath, [join(tools, 'scripts/films.mjs'), ...args], root);
  }

  it('run when nothing heavy runs', () => {
    const m = machine();
    expect(app(m)('tts', '--wav', 'wav').status).toBe(0);
    expect(m.calls()).toEqual([expect.stringContaining('lib/films/tts.py')]);
  });

  it('refuse beside Firebase emulators, a phone or another narration', () => {
    for (const ps of ['11 java java -jar cloud-firestore-emulator-v1.19.jar\n', qemu(7, '-avd', 'tb_emu'), '12 python3 python3 /x/tts.py\n']) {
      const m = machine({ ps });
      const result = app(m)('asr', '--wav', 'wav');
      expect(result.status).toBe(1);
      expect(result.text).toContain('--user-override');
      expect(m.calls()).toEqual([]);
    }
  });

  it("speak as the app's ci-tools.json says", () => {
    const m = machine();
    expect(app(m, { module: 'films/films.mjs', instruct: 'Speak calmly.' })('tts', '--wav', 'wav').status).toBe(0);
    expect(m.calls()).toEqual([expect.stringMatching(/--threads 8 --instruct Speak calmly\.$/)]);
  });

  it('refuse an unknown flag, a flag of another task, or one without its value', () => {
    for (const args of [['tts', '--wav', 'w', '--from', 'a'], ['asr', '--wav'], ['record', '--wav', 'w', '--out', 'o', '--user-override'], ['tts', '--wavs', 'w']]) {
      const m = machine();
      const result = app(m)(...args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('usage: sabeel-ci films');
      expect(m.calls()).toEqual([]);
    }
  });

  it('record only with a whole films module, and publish only where films.publish says', () => {
    const m = machine();
    expect(app(m)('record', '--wav', 'w', '--out', 'o').stderr).toContain('the films module exports no catalogue');
    const publish = app(m)('publish', '--from', 'f');
    expect(publish.status).toBe(2);
    expect(publish.stderr).toContain('names nowhere to publish the films (films.publish)');
  });

  it('run beside them with --user-override', () => {
    const m = machine({ ps: qemu(7, '-avd', 'tb_emu') });
    expect(app(m)('tts', '--wav', 'wav', '--user-override').status).toBe(0);
    expect(m.calls()).toEqual([expect.stringMatching(/--out \S+\/app\/wav --threads 8$/)]);
    expect(m.calls()[0]).not.toContain('--user-override');
  });
});

describe('sabeel-ci machine', () => {
  it('shows memory, what runs and holds how much, and what may start', () => {
    const m = machine({ ps: qemu(7, '-avd', 'tb_emu'), phone: { populated: true, bytes: 6 * GiB } });
    const proc = join(m.home, 'proc');
    mkdirSync(join(proc, '7'), { recursive: true });
    writeFileSync(join(proc, '7', 'status'), 'Name:\tqemu\nVmRSS:\t 3145728 kB\nVmSwap:\t 1048576 kB\n');
    writeFileSync(join(m.home, 'meminfo'), 'MemTotal: 16000000 kB\nMemAvailable: 4194304 kB\nSwapTotal: 26214400 kB\nSwapFree: 20971520 kB\n');
    const env = { PROC_ROOT: proc, MEMINFO: join(m.home, 'meminfo') };
    const script = join(tools, 'scripts/machine.mjs');
    const text = m.run('env', [...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, script]).stdout;
    expect(text).toContain('Memory: 4.0 GB available of 15.3 GB; swap 5.0 of 25.0 GB used');
    expect(text).toContain('an Android emulator (tb_emu rw): pid 7, in a directory not readable here: 3.0 GB (+1.0 GB swapped)');
    expect(text).toMatch(/an iPhone simulator in \S+'s session: 6\.0 GB/);
    expect(text).toMatch(/an Android emulator +no: /);
    const json = JSON.parse(m.run('env', [...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, script, '--json']).stdout);
    expect(json.memory.availableGb).toBe(4);
    expect(json.running.map((job) => job.kind)).toEqual(['android', 'iphone']);
    expect(json.mayStart.narration.ok).toBe(false);
    expect(m.run(process.execPath, [script, '--jsn']).status).toBe(2);
  });
});
