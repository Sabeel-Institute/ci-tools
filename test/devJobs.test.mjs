import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const procs = fileURLToPath(new URL('../scripts/lib/procs.sh', import.meta.url));
const roots = [];
const strays = [];
afterEach(() => {
  for (const p of strays.splice(0)) p.kill();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A checkout to run a dev script's helpers in. */
function checkout() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-tools-dev-')));
  roots.push(root);
  const sh = (script) => spawnSync('bash', ['-c', `. ${JSON.stringify(procs)}; ${script}`], { cwd: root, encoding: 'utf8' });
  return { root, sh };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a dev script's jobs", () => {
  it('are started in a group of their own, and stop takes the group and its children', () => {
    const { root, sh } = checkout();
    // A job whose child leaves for a group of its own, as firebase's java does.
    const started = sh(`dev_launch .dev-pids shots/dev-job.log bash -c 'setsid sleep 60 & echo child $!; sleep 60'`);
    expect(started.status, started.stderr).toBe(0);
    const group = Number(readFileSync(join(root, '.dev-pids'), 'utf8').trim());
    let child = 0;
    for (let i = 0; i < 50 && !child; i++) {
      spawnSync('sleep', ['0.1']);
      child = Number(/child (\d+)/.exec(readFileSync(join(root, 'shots/dev-job.log'), 'utf8'))?.[1] ?? 0);
    }
    expect(alive(group) && alive(child)).toBe(true);
    const stopped = sh(`dev_stop .dev-pids "$PWD"`);
    expect(stopped.status, stopped.stderr).toBe(0);
    expect(stopped.stdout).toContain(`stopping group ${group}`);
    expect(stopped.stdout).toContain("this checkout's ports are clear");
    expect(alive(group) || alive(child)).toBe(false);
    expect(existsSync(join(root, '.dev-pids'))).toBe(false);
  });

  it('leave a recorded group working elsewhere alone', () => {
    const { sh } = checkout();
    const other = spawn('sleep', ['60'], { cwd: tmpdir(), detached: true });
    strays.push(other);
    const stopped = sh(`echo ${other.pid} > .dev-pids; dev_stop .dev-pids "$PWD"`);
    expect(stopped.status).toBe(0);
    expect(stopped.stderr).toContain(`group ${other.pid} is no longer this checkout's; left alone`);
    expect(alive(other.pid)).toBe(true);
  });

  it('fail, naming the holder, when a port of the checkout is held by something not started here', async () => {
    const { sh } = checkout();
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const stopped = sh(`dev_stop .dev-pids "$PWD" ${port}`);
      expect(stopped.status).toBe(1);
      expect(stopped.stderr).toContain(`${port} held by pid ${process.pid}`);
      expect(stopped.stderr).toContain('not started from here');
    } finally {
      server.close();
    }
  });

  it('wait for the auth trigger in the emulators log', () => {
    const { sh } = checkout();
    const found = sh(`echo 'functions: onUserCreate: auth function initialized.' > e.log; dev_wait_auth_trigger e.log`);
    expect(found.status).toBe(0);
    expect(found.stdout).toContain('auth trigger registered');
  });
});
