import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expectedFlows, flowResults, flowsToRetry } from '../scripts/lib/maestro-report.mjs';

/** A JUnit report as Maestro 2 writes it: one testcase per flow, its file and status. */
const report = (cases) => `<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="Test Suite" device="emulator-5554" tests="${cases.length}" failures="0" time="80.1">
${cases.join('\n')}
  </testsuite>
</testsuites>
`;
const passed = (name, status = 'SUCCESS') => `    <testcase id="${name}" name="${name}" classname="${name}" file="maestro/${name}.yaml" time="40.0" status="${status}"/>`;
const failed = (name, status = 'ERROR') => `    <testcase id="${name}" name="${name}" classname="${name}" file="maestro/${name}.yaml" time="12.5" status="${status}">
      <failure>Element not found: Text matching regex: Save</failure>
    </testcase>`;

const home = process.cwd();
const roots = [];
afterEach(() => {
  process.chdir(home);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A working directory with `flows` in maestro/ and the report, entered for the test. */
function checkout(flows, xml) {
  const root = mkdtempSync(join(tmpdir(), 'maestro-report-'));
  roots.push(root);
  mkdirSync(join(root, 'maestro', 'steps'), { recursive: true });
  for (const name of flows) writeFileSync(join(root, 'maestro', name), 'appId: ${APP_ID}\n');
  writeFileSync(join(root, 'maestro', 'steps', 'sign-in.yaml'), 'appId: ${APP_ID}\n');
  if (xml !== undefined) writeFileSync(join(root, 'report.xml'), xml);
  process.chdir(root);
  return root;
}

describe('flowResults', () => {
  it('names each flow and whether it passed', () => {
    expect(flowResults(report([passed('staff'), failed('student'), passed('notes', 'WARNING')]))).toEqual([
      { file: 'maestro/staff.yaml', passed: true },
      { file: 'maestro/student.yaml', passed: false },
      { file: 'maestro/notes.yaml', passed: true },
    ]);
  });

  it('fails a flow with a failure inside it, whatever its status says, and one cancelled', () => {
    const odd = failed('board', 'SUCCESS');
    expect(flowResults(report([odd, passed('board2', 'CANCELED')]))).toEqual([
      { file: 'maestro/board.yaml', passed: false },
      { file: 'maestro/board2.yaml', passed: false },
    ]);
  });

  it('reads nothing from a report with no flows in it', () => {
    expect(flowResults('')).toEqual([]);
    expect(flowResults(report([]))).toEqual([]);
  });
});

describe('expectedFlows', () => {
  it("is a directory's top-level flows, never its subflows, or the one file given", () => {
    checkout(['student.yaml', 'staff.yaml', 'README.md']);
    expect(expectedFlows('maestro')).toEqual(['maestro/staff.yaml', 'maestro/student.yaml']);
    expect(expectedFlows('maestro/staff.yaml')).toEqual(['maestro/staff.yaml']);
  });

  it('is unknown for a directory with a config.yaml, whose selection is Maestro\'s', () => {
    checkout(['staff.yaml', 'config.yaml']);
    expect(expectedFlows('maestro')).toBeNull();
  });
});

describe('flowsToRetry', () => {
  it('is the flows that failed', () => {
    checkout(['staff.yaml', 'student.yaml'], report([passed('staff'), failed('student')]));
    expect(flowsToRetry('maestro', 'report.xml')).toEqual(['maestro/student.yaml']);
    expect(flowsToRetry('./maestro/', 'report.xml')).toEqual(['maestro/student.yaml']);
  });

  it('adds the flows a run that ended early never reached', () => {
    checkout(['a.yaml', 'b.yaml', 'c.yaml'], report([failed('a')]));
    expect(flowsToRetry('maestro', 'report.xml')).toEqual(['maestro/a.yaml', 'maestro/b.yaml', 'maestro/c.yaml']);
  });

  it('matches the report to the flows however the path was spelled', () => {
    const root = checkout(['board.yaml']);
    writeFileSync('report.xml', report([failed('board')]).replace('file="maestro/board.yaml"', `file="${join(root, 'maestro', 'board.yaml')}"`));
    expect(flowsToRetry('maestro/board.yaml', 'report.xml')).toEqual(['maestro/board.yaml']);
  });

  it('is empty when every flow passed, and unknown with no report or a selection only Maestro knows', () => {
    checkout(['staff.yaml'], report([passed('staff')]));
    expect(flowsToRetry('maestro', 'report.xml')).toEqual([]);
    expect(flowsToRetry('maestro', 'missing.xml')).toBeNull();
    writeFileSync('maestro/config.yaml', 'flows:\n  - staff.yaml\n');
    expect(flowsToRetry('maestro', 'report.xml')).toBeNull();
  });
});
