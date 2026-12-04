// What a Maestro run's JUnit report says about each flow, for native-e2e's
// second try at the flows that failed. Node built-ins only.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** A flow's path as the working directory sees it, however it was spelled. */
const plain = (file) => relative(process.cwd(), resolve(file));

const attribute = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? null;

/**
 * Each flow the report names: its file and whether it passed. Maestro writes
 * one `<testcase>` per flow with `file` and `status` (SUCCESS, WARNING,
 * ERROR, CANCELED…); a `<failure>` or `<error>` inside one fails it too.
 */
export function flowResults(xml) {
  const results = [];
  for (const match of xml.matchAll(/<testcase\b[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const tag = match[0].slice(0, match[0].indexOf('>') + 1);
    const file = attribute(tag, 'file');
    if (!file) continue;
    const status = attribute(tag, 'status');
    const failedInside = /<(failure|error)\b/.test(match[2] ?? '');
    results.push({ file, passed: (status === 'SUCCESS' || status === 'WARNING') && !failedInside });
  }
  return results;
}

/**
 * The flows Maestro runs for `path`: the file itself, or a directory's
 * top-level .yaml and .yml files. Null for a directory with a config.yaml,
 * whose selection only Maestro knows.
 */
export function expectedFlows(path) {
  if (!statSync(path).isDirectory()) return [path];
  const files = readdirSync(path).filter((name) => /\.ya?ml$/.test(name)).sort();
  if (files.some((name) => /^config\.ya?ml$/.test(name))) return null;
  return files.map((name) => join(path, name));
}

/**
 * The flows to run again after a failed run: those the report failed, and
 * those it should have run and does not name (a run that ended early). Null
 * when that cannot be known: no report, or a selection only Maestro knows.
 */
export function flowsToRetry(path, reportFile) {
  const expected = expectedFlows(path);
  let xml;
  try {
    xml = readFileSync(reportFile, 'utf8');
  } catch {
    return null;
  }
  if (!expected) return null;
  const results = flowResults(xml).map((result) => ({ ...result, file: plain(result.file) }));
  const named = new Set(results.map((result) => result.file));
  const failed = results.filter((result) => !result.passed).map((result) => result.file);
  return [...new Set([...failed, ...expected.map(plain).filter((file) => !named.has(file))])];
}
