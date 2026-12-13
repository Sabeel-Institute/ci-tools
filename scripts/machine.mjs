import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What runs on this machine and what may start beside it, from the one rule
 * table every start reads (scripts/lib/heavy.sh, `may_start_beside`):
 *
 *   sabeel-ci machine          memory, what runs and holds how much, what may start now
 *   sabeel-ci machine --json   the same for a script or an agent
 *
 * It looks across every user's sessions, as memory is the machine's, and
 * stops nothing. A job that may not start says why; the start itself refuses
 * the same way, and takes --user-override when the user asked for both.
 */
const TOOLS = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HEAVY = join(TOOLS, 'scripts', 'lib', 'heavy.sh');
const KINDS = { android: 'an Android emulator', iphone: 'the iPhone simulator', narration: 'the films\' narration or its check' };
const GB = 1024 ** 3;

function heavy(...args) {
  const r = spawnSync('bash', [HEAVY, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`heavy.sh ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean);
}

/** Bytes from a /proc file's "Key:  N kB" line; 0 when unreadable. */
function kb(file, key) {
  try {
    const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${key}:`));
    return line ? Number(line.split(/\s+/)[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

/** RAM and swap a job holds: a process's own, or a phone's whole x86Sim slice. */
function held(kind, where) {
  if (kind === 'iphone') {
    const read = (name) => {
      try {
        return Number(readFileSync(join(where, name), 'utf8').trim());
      } catch {
        return 0;
      }
    };
    return { ram: read('memory.current'), swap: read('memory.swap.current') };
  }
  const proc = process.env.PROC_ROOT ?? '/proc';
  return { ram: kb(join(proc, where, 'status'), 'VmRSS'), swap: kb(join(proc, where, 'status'), 'VmSwap') };
}

function main(args) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    console.error('usage: sabeel-ci machine [--json]');
    process.exit(2);
  }
  const meminfo = process.env.MEMINFO ?? '/proc/meminfo';
  const memory = {
    available: kb(meminfo, 'MemAvailable'), total: kb(meminfo, 'MemTotal'),
    swapFree: kb(meminfo, 'SwapFree'), swapTotal: kb(meminfo, 'SwapTotal'),
  };
  const lines = heavy();
  const described = heavy('--describe');
  const running = lines.map((line, i) => {
    const [kind, where] = line.split(' ');
    return { kind, description: described[i], ...held(kind, where) };
  });
  const mayStart = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, heavy('--blockers', kind)]));

  if (args[0] === '--json') {
    const gb = (bytes) => Math.round((bytes / GB) * 10) / 10;
    console.log(JSON.stringify({
      memory: { availableGb: gb(memory.available), totalGb: gb(memory.total), swapUsedGb: gb(memory.swapTotal - memory.swapFree), swapTotalGb: gb(memory.swapTotal) },
      running: running.map(({ kind, description, ram, swap }) => ({ kind, description, ramGb: gb(ram), swapGb: gb(swap) })),
      mayStart: Object.fromEntries(Object.entries(mayStart).map(([kind, blockers]) => [kind, { ok: blockers.length === 0, blockers }])),
    }, null, 2));
    return;
  }
  const gb = (bytes) => (bytes / GB).toFixed(1);
  console.log(`Memory: ${gb(memory.available)} GB available of ${gb(memory.total)} GB; swap ${gb(memory.swapTotal - memory.swapFree)} of ${gb(memory.swapTotal)} GB used`);
  console.log('Running:');
  if (running.length === 0) console.log('  nothing heavy');
  for (const job of running) {
    console.log(`  ${job.description}: ${gb(job.ram)} GB${job.swap > GB / 10 ? ` (+${gb(job.swap)} GB swapped)` : ''}`);
  }
  console.log('May start now (one phone at a time, the narration alone):');
  for (const [kind, blockers] of Object.entries(mayStart)) {
    console.log(`  ${KINDS[kind].padEnd(34)} ${blockers.length === 0 ? 'yes' : `no: ${blockers.join('; ')} runs`}`);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
