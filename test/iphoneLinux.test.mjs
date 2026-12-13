import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/iphone-linux.sh', import.meta.url));
const fixtures = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * agent-sim, gh and ps as small scripts in a HOME's .local/bin, which the
 * command puts first on PATH. agent-sim logs every call to calls.log and
 * answers from files beside it: `snapshot` and `wait` take the next of
 * snapshot.1, snapshot.2 ... (the last repeats), `status` and `doctor` one
 * file each.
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
  stub('agent-sim', `
echo "$*" >> "${state}/calls.log"
queue() { # name -> the next file of name.N, or the last
  n=$(cat "${state}/$1.count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${state}/$1.count"
  while [ ! -e "${state}/$1.$n" ] && [ $n -gt 1 ]; do n=$((n - 1)); done
  echo "${state}/$1.$n"
}
case "$1" in
  status) cat "${state}/status" ;;
  doctor) f="${state}/doctor"; [ -e "$f" ] && cat "$f"; exit "$(cat "${state}/doctor.exit" 2>/dev/null || echo 0)" ;;
  snapshot) f=$(queue snapshot); [ -e "$f" ] && cat "$f" ;;
  wait) f=$(queue wait); exit "$(cat "$f" 2>/dev/null || echo 0)" ;;
  *) echo "$1 ok" ;;
esac`);
  // pid, program and command line; earlyoom's command line names qemu, its program does not
  stub('ps', `cat "${state}/ps" 2>/dev/null || true`);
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
    status: 'p\trunning\tiPhone18,1\n',
    ps: '1 bash bash\n2 node node\n3 earlyoom /usr/bin/earlyoom -m 3 --prefer ^(qemu-system-x86|java)$\n',
  };
  for (const [name, content] of Object.entries({ ...defaults, ...files })) writeFileSync(join(state, name), content);
  const cgroups = join(home, 'cgroup');
  mkdirSync(cgroups);
  const env = { HOME: home, PATH: process.env.PATH, INOTIFY_FILE: inotify, MEMINFO: meminfo, TOAST_SETTLE_S: '0', CGROUP_ROOT: cgroups };
  return {
    home,
    meminfo,
    inotify,
    calls: () => (existsSync(join(state, 'calls.log')) ? readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n') : []),
    run: (...args) => {
      const result = spawnSync('bash', [script, ...args], { encoding: 'utf8', env, cwd: home });
      return { ...result, text: result.stdout + result.stderr };
    },
  };
}

describe('iphone-linux doctor', () => {
  it('passes when the machine is ready', () => {
    const result = phone().run('doctor');
    expect(result.status).toBe(0);
    expect(result.text).toContain('ok    inotify instances: 1024');
  });

  it('fails below 1024 inotify instances and says what to run', () => {
    const p = phone();
    writeFileSync(p.inotify, '128\n');
    const result = p.run('doctor');
    expect(result.status).toBe(1);
    expect(result.text).toContain('max_user_instances is 128');
    expect(result.text).toContain('sysctl --system');
  });

  const android = '7 qemu-system-x86 /sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless -avd tb_emu -no-window\n';
  const narration = '8 python3 /home/x/.cache/uv/bin/python3 /tools/lib/films/tts.py --model 1.7B\n';

  it('fails while an Android emulator runs, by program name', () => {
    const result = phone({ ps: android }).run('doctor');
    expect(result.status).toBe(1);
    expect(result.text).toContain('--user-override');
    // earlyoom's command line names qemu; its program name does not (the default ps)
    expect(phone().run('doctor').status).toBe(0);
  });

  it('fails while the films narration runs', () => {
    expect(phone({ ps: narration }).run('doctor').status).toBe(1);
  });

  it('only warns about an Android emulator with --user-override', () => {
    const result = phone({ ps: android }).run('doctor', '--user-override');
    expect(result.status).toBe(0);
    expect(result.text).toContain('warn: --user-override');
  });

  it('rejects an unknown flag', () => {
    expect(phone().run('doctor', '--force').status).toBe(1);
  });

  it('warns, and still passes, when memory is short and the phone is off', () => {
    const p = phone({ status: 'p\tstopped\tiPhone18,1\n' });
    writeFileSync(p.meminfo, 'MemAvailable:    3145728 kB\n');
    const result = p.run('doctor');
    expect(result.status).toBe(0);
    expect(result.text).toContain('warn: 3.0 GB available');
  });

  it("fails when agent-sim's own checks fail", () => {
    expect(phone({ 'doctor.exit': '1' }).run('doctor').status).toBe(1);
  });
});

describe('iphone-linux start', () => {
  it('leaves a running phone alone: up would reboot it', () => {
    const p = phone();
    expect(p.run('start').status).toBe(0);
    expect(p.calls()).not.toContain('up');
  });

  it('boots a phone that is off', () => {
    const p = phone({ status: 'p\tstopped\tiPhone18,1\n' });
    expect(p.run('start').status).toBe(0);
    expect(p.calls()).toContain('up');
  });

  it('refuses to boot the phone beside an Android emulator', () => {
    const p = phone({ status: 'p\tstopped\tiPhone18,1\n', ps: '7 qemu-system-x86 qemu -avd tb_emu\n' });
    const result = p.run('start');
    expect(result.status).toBe(1);
    expect(result.text).toContain('--user-override');
    expect(p.calls()).not.toContain('up');
  });

  it('boots it beside one with --user-override', () => {
    const p = phone({ status: 'p\tstopped\tiPhone18,1\n', ps: '7 qemu-system-x86 qemu -avd tb_emu\n' });
    expect(p.run('start', '--user-override').status).toBe(0);
    expect(p.calls()).toContain('up');
  });

  it('does not take a saved phone for the running one', () => {
    const p = phone({ status: 'snap-p\tsaved (snapshot-phone)\tiPhone18,1\np\tstopped\tiPhone18,1\n' });
    p.run('start');
    expect(p.calls()).toContain('up');
  });
});

describe('iphone-linux tap', () => {
  const screen = '@e1 button "Add subtask" disabled (300,621)\n@e2 button "Open board" (123,100)\n';

  it('refuses a disabled element without tapping it', () => {
    const p = phone({ 'snapshot.1': screen });
    const result = p.run('tap', 'Add subtask');
    expect(result.status).toBe(1);
    expect(result.text).toContain('is disabled');
    expect(p.calls().filter((c) => c.startsWith('tap'))).toEqual([]);
  });

  it('refuses text that is not on screen', () => {
    const p = phone({ 'snapshot.1': screen });
    expect(p.run('tap', 'Nope').status).toBe(1);
    expect(p.calls().filter((c) => c.startsWith('tap'))).toEqual([]);
  });

  it('taps once when what it should show appears', () => {
    const p = phone({ 'snapshot.1': screen });
    expect(p.run('tap', 'Open board', '--then', 'Board notes').status).toBe(0);
    expect(p.calls().filter((c) => c.startsWith('tap'))).toEqual(['tap Open board']);
  });

  it('taps again when the first tap showed nothing, and says so', () => {
    const p = phone({ 'snapshot.1': screen, 'wait.1': '1', 'wait.2': '0' });
    const result = p.run('tap', 'Open board', '--then', 'Board notes');
    expect(result.status).toBe(0);
    expect(result.text).toContain('tapping once more');
    expect(p.calls().filter((c) => c.startsWith('tap'))).toEqual(['tap Open board', 'tap Open board']);
  });

  it('fails after two taps that showed nothing', () => {
    const p = phone({ 'snapshot.1': screen, 'wait.1': '1' });
    const result = p.run('tap', 'Open board', '--then', 'Board notes');
    expect(result.status).toBe(1);
    expect(result.text).toContain('twice');
    expect(p.calls().filter((c) => c.startsWith('tap'))).toHaveLength(2);
  });

  it('rejects an unknown flag', () => {
    expect(phone({ 'snapshot.1': screen }).run('tap', 'Open board', '--wait', 'x').status).toBe(1);
  });
});

describe('iphone-linux dismiss-toasts', () => {
  const toast = (y) => `@e9 element "!, Open debugger to view warnings." (201,${y})`;

  it('taps the close button of each toast until none is left', () => {
    const p = phone({
      'snapshot.1': `${toast(758)}\n${toast(812)}\n@e1 button "Boards" (40,816)`,
      'snapshot.2': `${toast(812)}\n@e1 button "Boards" (40,816)`,
      'snapshot.3': '@e1 button "Boards" (40,816)',
    });
    expect(p.run('dismiss-toasts').status).toBe(0);
    expect(p.calls().filter((c) => c.startsWith('tap'))).toEqual(['tap 369 758', 'tap 369 812']);
  });

  it('does nothing when there is none', () => {
    const p = phone({ 'snapshot.1': '@e1 button "Boards" (40,816)' });
    expect(p.run('dismiss-toasts').status).toBe(0);
    expect(p.calls().filter((c) => c.startsWith('tap'))).toEqual([]);
  });

  it('fails when a toast will not go', () => {
    expect(phone({ 'snapshot.1': toast(812) }).run('dismiss-toasts').status).toBe(1);
  });
});

describe('iphone-linux open', () => {
  it('needs --ready: a link sent while the app loads is dropped', () => {
    const p = phone();
    const result = p.run('open', 'app:///c/1');
    expect(result.status).toBe(1);
    expect(p.calls().filter((c) => c.startsWith('open'))).toEqual([]);
  });

  it('waits for the app, then opens the link', () => {
    const p = phone();
    expect(p.run('open', 'app:///c/1', '--ready', 'Overview').status).toBe(0);
    expect(p.calls().filter((c) => c === 'wait Overview --timeout 60' || c.startsWith('open'))).toEqual(['wait Overview --timeout 60', 'open app:///c/1']);
  });

  it('does not open it when the app never shows', () => {
    const p = phone({ 'wait.1': '1' });
    expect(p.run('open', 'app:///c/1', '--ready', 'Overview').status).toBe(1);
    expect(p.calls().filter((c) => c.startsWith('open'))).toEqual([]);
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
    const result = p.run('app', '--sha', sha, '--dir', dir);
    expect(result.status).toBe(0);
    expect(p.calls()).toContain(`gh run download 12345 --name native-ios-app-${sha} --dir ${dir}`);
    expect(p.calls()).toContain(`install ${dir}/Example.app`);
  });

  it('does not install onto a phone that is off', () => {
    const p = phone({ artifact: '12345\n', status: 'p\tstopped\tiPhone18,1\n' });
    expect(p.run('app', '--sha', sha, '--dir', join(p.home, 'd')).status).toBe(1);
    expect(p.calls().filter((c) => c.startsWith('install'))).toEqual([]);
  });
});

describe('iphone-linux usage', () => {
  it('names the commands for an unknown one', () => {
    const result = phone().run('nothing');
    expect(result.status).toBe(2);
    expect(result.text).toContain('iphone-linux doctor');
  });
});
