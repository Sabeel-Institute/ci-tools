import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/iphone-linux.sh', import.meta.url));
const fixtures = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const limits = (running = ['p'], starting = []) => JSON.stringify({ usage: { running, starting } });

/**
 * x86sim, gh and ps as small scripts in a HOME's .local/bin, which the
 * command puts first on PATH. x86sim logs every call to calls.log and answers
 * from files beside it: `snapshot` and `wait-for` take the next of
 * snapshot.1, snapshot.2 ... (the last repeats); `expect` exits with
 * expect.exit and prints expect.out; `limits --json` prints limits.
 */
function phone(files = {}) {
  const home = mkdtempSync(join(tmpdir(), 'iphone-linux-'));
  fixtures.push(home);
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const state = join(home, 'state');
  mkdirSync(state);
  stub('x86sim', `
echo "$*" >> "${state}/calls.log"
queue() { # name -> the next file of name.N, or the last
  n=$(cat "${state}/$1.count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${state}/$1.count"
  while [ ! -e "${state}/$1.$n" ] && [ $n -gt 1 ]; do n=$((n - 1)); done
  echo "${state}/$1.$n"
}
[ "$1" = --phone ] && shift 2
case "$1 \${2:-}" in
  "limits --json") cat "${state}/limits" ;;
  "limits check") exit "$(cat "${state}/limits-check.exit" 2>/dev/null || echo 0)" ;;
  "check "*) exit "$(cat "${state}/check.exit" 2>/dev/null || echo 0)" ;;
  "device path") grep -qx "$3" "${state}/devices" ;;
  "device list") echo "device-a64-$3  iPhone 17 Pro  1206x2622  iOS  27.2  p" ;;
  "snapshot "*) f=$(queue snapshot); echo "device p · 402x874 pt · front app"; [ -e "$f" ] && cat "$f"; echo "(3 elements, 5 ms)" >&2 ;;
  "wait-for "*) f=$(queue wait); exit "$(cat "$f" 2>/dev/null || echo 0)" ;;
  "expect "*) cat "${state}/expect.out" 2>/dev/null; exit "$(cat "${state}/expect.exit" 2>/dev/null || echo 0)" ;;
  "wait home") exit "$(cat "${state}/home.exit" 2>/dev/null || echo 0)" ;;
  *) echo "$1 ok" ;;
esac`);
  // pid, program and command line; earlyoom's command line names qemu, its program does not
  stub('ps', `cat "${state}/ps" 2>/dev/null || true`);
  stub('ss', 'exit 0');
  stub('gh', `echo "gh $*" >> "${state}/calls.log"
case "$1" in
  api) cat "${state}/artifact" 2>/dev/null || true ;;
  run) dir=; while [ $# -gt 0 ]; do [ "$1" = --dir ] && dir=$2; shift; done; mkdir -p "$dir/Example.app" ;;
esac`);
  const meminfo = join(home, 'meminfo');
  writeFileSync(meminfo, 'MemAvailable:    10485760 kB\n');
  const inotify = join(home, 'inotify');
  writeFileSync(inotify, '1024\n');
  const defaults = {
    limits: limits(),
    devices: 'p\n',
    ps: '1 bash bash\n2 node node\n3 earlyoom /usr/bin/earlyoom -m 3 --prefer ^(qemu-system-x86|java)$\n',
  };
  for (const [name, content] of Object.entries({ ...defaults, ...files })) writeFileSync(join(state, name), content);
  const cgroups = join(home, 'cgroup');
  mkdirSync(cgroups);
  const env = {
    HOME: home, PATH: process.env.PATH, INOTIFY_FILE: inotify, MEMINFO: meminfo, TOAST_SETTLE_S: '0', CGROUP_ROOT: cgroups, SABEEL_IPHONE: 'p', HEAVY_LOCK: join(home, 'start.lock'), HEAVY_SHOW_S: '0',
  };
  return {
    home,
    meminfo,
    inotify,
    cgroups,
    env,
    state,
    calls: () => (existsSync(join(state, 'calls.log')) ? readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n') : []),
    run: (...args) => {
      const result = spawnSync('bash', [script, ...args], { encoding: 'utf8', env, cwd: home });
      return { ...result, text: result.stdout + result.stderr };
    },
  };
}

/** A phone in another user's session: x86Sim's slice there holds processes. */
function otherUsersPhone(cgroups) {
  const slice = join(cgroups, 'user.slice/user-4242.slice/user@4242.service/x86sim.slice');
  mkdirSync(slice, { recursive: true });
  writeFileSync(join(slice, 'cgroup.events'), 'populated 1\n');
  writeFileSync(join(slice, 'memory.current'), '6442450944\n');
}

const android = '7 qemu-system-x86 /sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless -avd tb_emu -no-window\n';
const narration = '8 python3 /home/x/.cache/uv/bin/python3 /tools/lib/films/tts.py --model 1.7B\n';

describe('iphone-linux doctor', () => {
  it('passes when the machine is ready', () => {
    const result = phone().run('doctor');
    expect(result.status).toBe(0);
    expect(result.text).toContain('ok    inotify instances: 1024');
    expect(result.text).toContain('ok    phone p exists');
  });

  it('says how to make the phone when there is none', () => {
    const result = phone({ devices: 'other\n' }).run('doctor');
    expect(result.status).toBe(1);
    expect(result.text).toContain('x86sim device create --model "iPhone 17 Pro" p');
  });

  it('fails below 1024 inotify instances and says what to run', () => {
    const p = phone();
    writeFileSync(p.inotify, '128\n');
    const result = p.run('doctor');
    expect(result.status).toBe(1);
    expect(result.text).toContain('max_user_instances is 128');
    expect(result.text).toContain('sysctl --system');
  });

  it('fails while an Android emulator runs, by program name', () => {
    const result = phone({ ps: android }).run('doctor');
    expect(result.status).toBe(1);
    expect(result.text).toContain('--user-override');
    // earlyoom's command line names qemu; its program name does not (the default ps)
    expect(phone().run('doctor').status).toBe(0);
  });

  it('fails while the films narration or another iPhone runs', () => {
    expect(phone({ ps: narration }).run('doctor').status).toBe(1);
    expect(phone({ limits: limits(['p', 'q']) }).run('doctor').text).toContain('another iPhone simulator, q');
    const p = phone();
    otherUsersPhone(p.cgroups);
    expect(p.run('doctor').text).toContain("in another user's session");
  });

  it('only warns about them with --user-override', () => {
    const result = phone({ ps: android }).run('doctor', '--user-override');
    expect(result.status).toBe(0);
    expect(result.text).toContain('warn: --user-override');
  });

  it('warns, and still passes, when memory is short and the phone is off', () => {
    const p = phone({ limits: limits([]) });
    writeFileSync(p.meminfo, 'MemAvailable:    3145728 kB\n');
    const result = p.run('doctor');
    expect(result.status).toBe(0);
    expect(result.text).toContain('warn: 3.0 GB available');
  });

  it("fails when x86sim would not boot the phone, or its own checks fail", () => {
    expect(phone({ limits: limits([]), 'limits-check.exit': '3' }).run('doctor').status).toBe(1);
    expect(phone({ 'check.exit': '1' }).run('doctor').status).toBe(1);
  });

  it('rejects an unknown flag', () => {
    expect(phone().run('doctor', '--force').status).toBe(1);
  });
});

describe("iphone-linux doctor's /tmp", () => {
  const doctor = (mounts, df) => {
    const p = phone();
    writeFileSync(join(p.home, 'mounts'), mounts);
    writeFileSync(join(p.home, '.local/bin/df'), `#!/bin/sh\necho head\necho "tmpfs ${df}"\n`, { mode: 0o755 });
    p.env.MOUNTS = join(p.home, 'mounts');
    return p.run('doctor');
  };
  const quota = 'tmpfs /tmp tmpfs rw,nosuid,nodev,size=8000000k,usrquota 0 0\n';

  it("warns when this user's share of it is nearly used, though df shows room", () => {
    const result = doctor(quota, '8000 6300 1700 79% /tmp');
    expect(result.status).toBe(0);
    expect(result.text).toContain('warn: /tmp has 100 MB left for this user');
  });

  it('counts all of it where no share is set', () => {
    expect(doctor('/dev/sda1 / ext4 rw 0 0\n', '8000 6300 1700 79% /').text).toContain('ok    /tmp has 1700 MB left');
  });
});

describe('iphone-linux start and stop', () => {
  it('leaves a running phone alone', () => {
    const p = phone();
    expect(p.run('start').text).toContain('already running');
    expect(p.calls().filter((c) => c.startsWith('start'))).toEqual([]);
  });

  it('boots a phone that is off and waits for its home screen', () => {
    const p = phone({ limits: limits([]) });
    expect(p.run('start').status).toBe(0);
    expect(p.calls()).toContain('start p');
    expect(p.calls()).toContain('--phone p wait home 300');
  });

  it('draws fast from that boot on, or in full when asked', () => {
    const p = phone({ limits: limits([]) });
    p.run('start');
    expect(p.calls().indexOf('--phone p fidelity fast')).toBeGreaterThan(-1);
    expect(p.calls().indexOf('--phone p fidelity fast')).toBeLessThan(p.calls().indexOf('start p'));
    const full = phone({ limits: limits([]) });
    full.env.SABEEL_IPHONE_FIDELITY = 'high';
    full.run('start');
    expect(full.calls()).toContain('--phone p fidelity high');
  });

  it("gives x86sim the one TMPDIR it can mount in, whatever the caller's", () => {
    const p = phone({ limits: limits([]) });
    writeFileSync(join(p.home, '.local/bin/x86sim'), `#!/bin/sh\necho "$TMPDIR" >> "${p.home}/tmpdirs"\n[ "$1" = limits ] && echo '${limits([])}'\nexit 0\n`, { mode: 0o755 });
    p.env.TMPDIR = '/var/tmp';
    p.run('start');
    expect(new Set(readFileSync(join(p.home, 'tmpdirs'), 'utf8').trim().split('\n'))).toEqual(new Set(['/tmp']));
  });

  it('counts a phone still booting as running', () => {
    const p = phone({ limits: limits([], ['p']) });
    p.run('start');
    expect(p.calls()).not.toContain('start p');
  });

  it('fails when the home screen never shows', () => {
    expect(phone({ limits: limits([]), 'home.exit': '1' }).run('start').status).toBe(1);
  });

  it('refuses to boot the phone beside an Android emulator', () => {
    const p = phone({ limits: limits([]), ps: android });
    const result = p.run('start');
    expect(result.status).toBe(1);
    expect(result.text).toContain('--user-override');
    expect(p.calls()).not.toContain('start p');
  });

  it('boots it beside one with --user-override', () => {
    const p = phone({ limits: limits([]), ps: android });
    expect(p.run('start', '--user-override').status).toBe(0);
    expect(p.calls()).toContain('start p');
  });

  it('stops a running phone, and says so when it is off', () => {
    const p = phone();
    p.run('stop');
    expect(p.calls()).toContain('stop p');
    expect(phone({ limits: limits([]) }).run('stop').text).toContain('not running');
  });
});

describe('iphone-linux tap', () => {
  it('refuses a disabled or missing element without tapping it, saying what x86sim found', () => {
    const p = phone({ 'expect.exit': '1', 'expect.out': 'x86sim: FAIL "Add subtask" enabled: @e1 button "Add subtask" [disabled]\n' });
    const result = p.run('tap', 'Add subtask');
    expect(result.status).toBe(1);
    expect(result.text).toContain('[disabled]');
    expect(p.calls().filter((c) => c.includes(' tap '))).toEqual([]);
  });

  it('taps once when what it should show appears', () => {
    const p = phone();
    expect(p.run('tap', 'Open board', '--then', 'Board notes').status).toBe(0);
    expect(p.calls().filter((c) => c.includes(' tap '))).toEqual(['--phone p tap Open board']);
  });

  it('taps again when the first tap showed nothing, and says so', () => {
    const p = phone({ 'wait.1': '1', 'wait.2': '0' });
    const result = p.run('tap', 'Open board', '--then', 'Board notes');
    expect(result.status).toBe(0);
    expect(result.text).toContain('tapping once more');
    expect(p.calls().filter((c) => c.includes(' tap '))).toHaveLength(2);
  });

  it('fails after two taps that showed nothing', () => {
    const p = phone({ 'wait.1': '1' });
    const result = p.run('tap', 'Open board', '--then', 'Board notes');
    expect(result.status).toBe(1);
    expect(result.text).toContain('twice');
  });

  it('rejects an unknown flag', () => {
    expect(phone().run('tap', 'Open board', '--wait', 'x').status).toBe(1);
  });
});

describe('iphone-linux dismiss-toasts', () => {
  const toast = (y) => `@e9 element "!, Open debugger to view warnings." (201,${y})`;

  it("taps each toast's close button, in device pixels, until none is left", () => {
    const p = phone({
      'snapshot.1': '', // the scale
      'snapshot.2': `${toast(758)}\n${toast(812)}\n@e1 button "Boards" (40,816)`,
      'snapshot.3': `${toast(812)}\n@e1 button "Boards" (40,816)`,
      'snapshot.4': '@e1 button "Boards" (40,816)',
    });
    expect(p.run('dismiss-toasts').status).toBe(0);
    expect(p.calls().filter((c) => c.includes(' tap '))).toEqual(['--phone p tap 1107 2274', '--phone p tap 1107 2436']);
  });

  it('does nothing when there is none', () => {
    const p = phone({ 'snapshot.1': '@e1 button "Boards" (40,816)' });
    expect(p.run('dismiss-toasts').status).toBe(0);
    expect(p.calls().filter((c) => c.includes(' tap '))).toEqual([]);
  });

  it('fails when a toast will not go', () => {
    expect(phone({ 'snapshot.1': toast(812) }).run('dismiss-toasts').status).toBe(1);
  });
});

describe('iphone-linux open', () => {
  it('needs --ready: a link sent while the app loads is dropped', () => {
    const p = phone();
    expect(p.run('open', 'app:///c/1').status).toBe(1);
    expect(p.calls().filter((c) => c.includes(' open '))).toEqual([]);
  });

  it('waits for the app, then opens the link', () => {
    const p = phone();
    expect(p.run('open', 'app:///c/1', '--ready', 'Overview').status).toBe(0);
    expect(p.calls().filter((c) => c.includes('wait-for') || c.includes(' open '))).toEqual([
      '--phone p wait-for Overview --timeout 60',
      '--phone p open app:///c/1',
    ]);
  });

  it('does not open it when the app never shows', () => {
    const p = phone({ 'wait.1': '1' });
    expect(p.run('open', 'app:///c/1', '--ready', 'Overview').status).toBe(1);
    expect(p.calls().filter((c) => c.includes(' open '))).toEqual([]);
  });
});

describe('iphone-linux app', () => {
  const sha = 'a'.repeat(40);

  it('refuses a commit that is not 40 hex characters, before asking GitHub', () => {
    const p = phone();
    const result = p.run('app', '--sha', 'main');
    expect(result.status).toBe(1);
    expect(result.text).toContain('40-character commit');
    expect(p.calls().filter((c) => c.startsWith('gh'))).toEqual([]);
  });

  it('reports a gh that fails, not a silent exit', () => {
    const p = phone();
    writeFileSync(join(p.home, '.local/bin/gh'), '#!/usr/bin/env bash\necho "HTTP 401" >&2\nexit 1\n');
    const result = p.run('app', '--sha', sha);
    expect(result.status).toBe(1);
    expect(result.text).toContain('gh could not list artifacts');
  });

  it('says what to do when no artifact exists', () => {
    const result = phone().run('app', '--sha', sha);
    expect(result.status).toBe(1);
    expect(result.text).toContain(`native-ios-app-${sha}`);
    expect(result.text).toContain('7 days');
  });

  it('downloads the artifact of the commit and installs the app', () => {
    const p = phone({ artifact: '12345\n' });
    const dir = join(p.home, 'download');
    expect(p.run('app', '--sha', sha, '--dir', dir).status).toBe(0);
    expect(p.calls()).toContain(`gh run download 12345 --name native-ios-app-${sha} --dir ${dir}`);
    expect(p.calls()).toContain(`--phone p install ${dir}/Example.app`);
  });

  it('does not install onto a phone that is off', () => {
    const p = phone({ artifact: '12345\n', limits: limits([]) });
    expect(p.run('app', '--sha', sha, '--dir', join(p.home, 'd')).status).toBe(1);
    expect(p.calls().filter((c) => c.includes('install'))).toEqual([]);
  });
});

describe('iphone-linux build', () => {
  /** native-build stood in for: it prints the .app it would make. */
  function built(p) {
    const tools = join(p.home, 'tools');
    mkdirSync(join(tools, 'scripts'), { recursive: true });
    writeFileSync(join(tools, 'scripts/native-build.sh'), `echo "native-build $*" >> "${p.state}/calls.log"; echo "$2/Example.app"\n`);
    writeFileSync(join(p.home, 'ci-tools.json'), '{"name":"example"}');
    return (...args) => {
      const result = spawnSync('bash', [script, 'build', ...args], { encoding: 'utf8', env: { ...p.env, CI_TOOLS: tools }, cwd: p.home });
      return { ...result, text: result.stdout + result.stderr };
    };
  }

  it('builds here and installs on the running phone', () => {
    const p = phone();
    const result = built(p)();
    expect(result.status, result.text).toBe(0);
    expect(p.calls()).toContain(`native-build ios ${join(p.home, '.cache/sabeel-ci/iphone-linux/example')}`);
    expect(p.calls()).toContain(`--phone p install ${join(p.home, '.cache/sabeel-ci/iphone-linux/example/Example.app')}`);
    expect(result.text).toContain('installed ');
  });

  it('builds with the phone off and says how to install, passing --fresh on', () => {
    const p = phone({ limits: limits([]) });
    const result = built(p)('--fresh');
    expect(result.status, result.text).toBe(0);
    expect(p.calls().find((c) => c.startsWith('native-build'))).toMatch(/ --fresh$/);
    expect(p.calls().some((c) => c.includes(' install '))).toBe(false);
    expect(result.text).toContain('the phone is off');
  });

  it('refuses an unknown argument', () => {
    const result = built(phone())('--fast');
    expect(result.status).toBe(1);
    expect(result.text).toContain('build: unknown argument --fast');
  });
});

describe('iphone-linux usage', () => {
  it('names the commands for an unknown one', () => {
    const result = phone().run('nothing');
    expect(result.status).toBe(2);
    expect(result.text).toContain('iphone-linux doctor');
    expect(result.text).toContain('iphone-linux stop');
  });
});

describe('iphone-linux flows', () => {
  const flows = (files, ...args) => {
    const p = phone(files);
    mkdirSync(join(p.home, 'tools/scripts'), { recursive: true });
    writeFileSync(join(p.home, 'tools/scripts/native-e2e.sh'), `echo "native-e2e $*" >> "${p.state}/calls.log"\n`);
    p.env.CI_TOOLS = join(p.home, 'tools');
    return { ...p, result: p.run('flows', ...args) };
  };

  it("runs the app's own flows on a phone that is up", () => {
    const { calls, result } = flows({}, 'maestro/staff.yaml');
    expect(result.status).toBe(0);
    expect(calls()).toContain('native-e2e --ios maestro/staff.yaml');
    expect(calls()).not.toContain('start p');
  });

  it('boots one that is off, under the same rules as start', () => {
    expect(flows({ limits: limits([]) }).calls().slice(-1)).toEqual(['native-e2e --ios']);
    const beside = flows({ limits: limits([]), ps: android });
    expect(beside.result.status).toBe(1);
    expect(beside.calls().filter((c) => c.startsWith('native-e2e') || c === 'start p')).toEqual([]);
  });
});

describe('iphone-linux as-new', () => {
  it('puts back the build that was installed, not another', () => {
    const p = phone();
    mkdirSync(join(p.home, 'app'));
    writeFileSync(join(p.home, 'app/app.json'), JSON.stringify({ expo: { ios: { bundleIdentifier: 'org.example' } } }));
    const installed = join(p.home, 'Example.app');
    mkdirSync(installed);
    writeFileSync(join(installed, 'binary'), 'the build');
    writeFileSync(join(p.home, '.local/bin/x86sim'), `#!/usr/bin/env bash
echo "$*" >> "${p.state}/calls.log"
[ "$1" = --phone ] && shift 2
case $1 in
  limits) echo '${limits()}' ;;
  get_app_container) echo "${installed}" ;;
  uninstall) rm -rf "${installed}" ;;
  install) cat "$2/binary" > "${p.state}/put-back" ;;
esac
`, { mode: 0o755 });
    expect(p.run('as-new').status).toBe(0);
    expect(p.calls().filter((c) => /install/.test(c)).map((c) => c.split(' ').slice(2, 3)[0])).toEqual(['uninstall', 'install']);
    expect(readFileSync(join(p.state, 'put-back'), 'utf8')).toBe('the build');
  });
});

describe('iphone-linux sound', () => {
  // x86Sim's tap: a format frame, then samples, for as long as it is connected.
  const listen = async (level) => {
    const p = phone();
    writeFileSync(join(p.home, '.local/bin/x86sim'), `#!/bin/sh\nif [ "$1" = limits ]; then echo '${limits()}'; else echo "${p.home}/device-a64-p"; fi\n`, { mode: 0o755 });
    mkdirSync(join(p.home, 'run-a64-p'));
    const frame = (type, payload) => {
      const head = Buffer.alloc(9);
      head[0] = type;
      head.writeUInt32LE(2, 1);
      head.writeUInt32LE(payload.length, 5);
      return Buffer.concat([head, payload]);
    };
    const format = Buffer.alloc(8);
    format.writeUInt32LE(48000, 0);
    format.writeUInt32LE(2, 4);
    const samples = Buffer.alloc(4096);
    for (let at = 0; at < samples.length; at += 4) samples.writeFloatLE(at % 8 ? level : -level, at);
    const server = createServer((socket) => {
      socket.on('error', () => {});
      if (level === null) return;
      const bytes = Buffer.concat([frame(1, format), ...Array(20).fill(frame(2, samples))]);
      // Split inside a header and inside a payload, as a stream arrives.
      socket.write(bytes.subarray(0, 5));
      setTimeout(() => socket.write(bytes.subarray(5, 700)), 20);
      setTimeout(() => socket.write(bytes.subarray(700)), 40);
    });
    await new Promise((done) => server.listen(join(p.home, 'run-a64-p/simaudio-tap.sock'), done));
    const child = spawn('bash', [script, 'sound', '1'], { env: p.env, cwd: p.home });
    let text = '';
    child.stdout.on('data', (data) => (text += data));
    child.stderr.on('data', (data) => (text += data));
    const status = await new Promise((done) => child.on('close', done));
    server.close();
    return { status, text };
  };

  it('passes on something a person would hear, with its level', async () => {
    const result = await listen(0.1);
    expect(result.text).toContain('sound: -20 dB');
    expect(result.status).toBe(0);
  });

  it('fails on silence, whether the app plays it or plays nothing', async () => {
    expect(await listen(0)).toMatchObject({ status: 1, text: expect.stringContaining('the app plays silence') });
    expect(await listen(null)).toMatchObject({ status: 1, text: expect.stringContaining('nothing plays') });
  });
});
