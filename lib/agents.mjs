import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * AGENTS.md, the instructions every coding agent reads before a job.
 *
 * - ONE FILE FOR ALL OF THEM. Codex reads AGENTS.md and never CLAUDE.md;
 *   Claude Code reads AGENTS.md only where there is no CLAUDE.md, so a
 *   CLAUDE.md that comes back hides the rest without a word.
 * - SHORT. Codex stops at 32 KiB, part-way through a sentence, and Anthropic
 *   asks for under 200 lines: a longer file is followed less. What only some
 *   jobs need is in docs/, and AGENTS.md says when to read it.
 * - ITS POINTERS LEAD SOMEWHERE. An agent told to read a file that has moved
 *   goes on without it.
 */
export const MAX_LINES = 200;
export const MAX_BYTES = 25_000;

/** The files `text` points to: Markdown links, and paths to a .md file in code spans. */
export function pointers(text) {
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]);
  const spans = [...text.matchAll(/`([^`\s*<>…]+\.md)`/g)].map((match) => match[1]).filter((path) => path.includes('/'));
  return [...new Set([...links, ...spans])]
    .filter((path) => !/^(?:[a-z]+:|#|~|\/)/i.test(path))
    .map((path) => path.replace(/#.*$/, ''));
}

export function agentsProblems(root = '.') {
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter((path) => existsSync(join(root, path)));
  const found = tracked
    .filter((path) => /(^|\/)(CLAUDE(\.local)?|AGENTS\.override)\.md$/.test(path))
    .map((path) => `${path}: agents that find it stop reading AGENTS.md; put what it says there, or in docs/`);
  if (!existsSync(join(root, 'AGENTS.md'))) return [...found, 'there is no AGENTS.md, the instructions every coding agent reads'];
  const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const lines = text.trimEnd().split('\n').length;
  const bytes = statSync(join(root, 'AGENTS.md')).size;
  if (lines > MAX_LINES || bytes > MAX_BYTES) {
    found.push(`AGENTS.md is ${lines} lines and ${bytes} bytes; at most ${MAX_LINES} and ${MAX_BYTES}: move what only some jobs need to docs/, and say there when to read it`);
  }
  for (const path of pointers(text)) {
    if (!existsSync(join(root, path))) found.push(`AGENTS.md points to ${path}, which is not there`);
  }
  return found;
}
