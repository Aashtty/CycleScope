import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyzeTrace } from '../web/analysis.js';

const binary = new URL('../out/cyclescope', import.meta.url).pathname;
const source = name => readFileSync(new URL('../samples/' + name + '.asm', import.meta.url), 'utf8');
const raw = (program, flags) => execFileSync(binary, flags, { input: program, encoding: 'utf8', maxBuffer: 48 * 1024 * 1024 });
const run = (program, ...flags) => JSON.parse(raw(program, flags));
const finish = trace => trace.snapshots.at(-1);
const events = trace => trace.snapshots.flatMap(snapshot => snapshot.events.map(event => ({ ...event, cycle: snapshot.cycle })));

test('independent operations share an issue cycle and retire in dynamic program order', () => {
  const trace = run(source('parallel'));
  assert.equal(trace.verified, true);
  assert.deepEqual(finish(trace).architecture.registers, [0, 12, 7, 84, 19, 4, 3, 103]);
  assert.equal(finish(trace).architecture.memory[8], 103);
  assert.ok(trace.snapshots.some(snapshot => snapshot.events.filter(event => event.type === 'forward').length === 2));
  assert.deepEqual(events(trace).filter(event => event.type === 'retire').map(event => event.id), [1,2,3,4,5,6,7,8,9]);
  assert.ok(events(trace).some(event => event.type === 'stall' && event.detail.includes('ROB head')));
});

test('forwarding unlocks a true consumer without waiting for retirement', () => {
  const trace = run(source('dependencies'));
  assert.equal(trace.verified, true);
  assert.equal(finish(trace).architecture.registers[7], 28);
  const log = events(trace);
  const forwarded = log.find(event => event.id === 1 && event.type === 'forward');
  const consumer = log.find(event => event.id === 2 && event.type === 'issue');
  const retired = log.find(event => event.id === 1 && event.type === 'retire');
  assert.equal(consumer.cycle, forwarded.cycle);
  assert.ok(consumer.cycle < retired.cycle);
  const split = run(source('split'));
  assert.equal(finish(split).architecture.registers[7], 28);
  assert.ok(finish(split).cycle < finish(trace).cycle);
});

test('the ROB applies backpressure and never exceeds its capacity', () => {
  const trace = run(source('pressure'), '--rob-size', '4');
  assert.equal(trace.verified, true);
  assert.equal(trace.config.robSize, 4);
  assert.ok(trace.snapshots.every(snapshot => snapshot.rob.length <= 4));
  assert.ok(events(trace).some(event => event.type === 'stall' && event.detail === 'Reorder buffer is full'));
});

test('branch recovery discards completed wrong-path operations including stores and overwrites', () => {
  const program = 'MOV R1, 9\nBEQ R0, R0, end\nMOV R1, 47\nST [R0 + 4], R1\nHALT\nend: ADD R2, R1, R0\nHALT\n';
  const trace = run(program, '--predictor', 'not-taken', '--branch-latency', '9');
  assert.equal(trace.verified, true);
  assert.deepEqual(finish(trace).architecture.registers.slice(0, 3), [0, 9, 9]);
  assert.equal(finish(trace).architecture.memory[4], 0);
  assert.ok(trace.snapshots.some(snapshot => snapshot.instructions.some(d => d.op === 'ST' && d.stage === 'Writeback')));
  assert.ok(trace.snapshots.some(snapshot => snapshot.instructions.some(d => d.op === 'ST' && d.stage === 'Squashed')));
  assert.ok(!events(trace).some(event => event.type === 'retire' && event.id === 4));
});

test('retired branches train the adaptive predictor and static configurations diverge', () => {
  const adaptive = run(source('branch'));
  const taken = run(source('branch'), '--predictor', 'taken');
  const notTaken = run(source('branch'), '--predictor', 'not-taken');
  const retired = finish(adaptive);
  assert.equal(retired.metrics.branches, 5);
  assert.notDeepEqual(retired.predictor, adaptive.snapshots[0].predictor);
  assert.equal(finish(taken).metrics.correct, 4);
  assert.equal(finish(notTaken).metrics.correct, 1);
  assert.ok(finish(taken).cycle < finish(notTaken).cycle);
  assert.ok([adaptive, taken, notTaken].every(trace => trace.verified));
});

test('cold miss, hit, and conflict observe configured timing and committed stores', () => {
  const trace = run(source('memory'), '--hit-latency', '3', '--miss-latency', '12');
  const m = finish(trace).metrics;
  assert.equal(trace.verified, true);
  assert.equal(m.cacheMisses, 1);
  assert.equal(m.cacheHits, 1);
  assert.equal(finish(trace).architecture.memory[12], 9);
  assert.ok(events(trace).some(event => event.type === 'cache-miss' && event.detail.includes('12 execution')));
  assert.ok(events(trace).some(event => event.type === 'cache-hit' && event.detail.includes('3 execution')));
  const conflict = run('LD R1, [R0]\nLD R2, [R0+4]\nLD R3, [R0]\nHALT\n');
  assert.equal(finish(conflict).metrics.cacheMisses, 3);
});

test('trace analysis links a cache miss to its consumer and suggests a measured experiment', () => {
  const program = source('load-overlap');
  const fast = run(program, '--miss-latency', '8');
  const slow = run(program, '--miss-latency', '16');
  const timing = (trace, op) => trace.snapshots.flatMap(snapshot => snapshot.instructions)
    .find(d => d.op === op && d.stage === 'Issue');
  for (const trace of [fast, slow]) {
    const load = timing(trace, 'LD');
    const multiply = timing(trace, 'MUL');
    const add = timing(trace, 'ADD');
    assert.equal(trace.verified, true);
    assert.equal(finish(trace).architecture.registers[5], 10);
    assert.ok(load.issued < multiply.issued && multiply.issued < load.finish);
    assert.ok(add.sources.some(operand => operand.producer === load.id));
    assert.equal(add.issued, load.finish + 1);
  }
  assert.equal(timing(fast, 'MUL').issued, timing(slow, 'MUL').issued);
  assert.equal(timing(slow, 'ADD').issued - timing(fast, 'ADD').issued, 8);
  const report = analyzeTrace(fast);
  assert.equal(report.findings[0].instruction.op, 'LD');
  assert.match(report.findings[0].detail, /Line 6 waited.*Line 4 still issued/);
  assert.equal(report.experiment.field, 'missLatency');
  assert.equal(report.experiment.before, 8);
  assert.equal(report.experiment.after, 2);
  assert.equal(report.experiment.consumer.op, 'ADD');
});

test('trace analysis handles branches, a fault, and a program with no eligible experiment', () => {
  const branch = analyzeTrace(run(source('branch'), '--predictor', 'not-taken'));
  assert.ok(branch.findings.some(finding => finding.kind === 'Branch recovery' && finding.cycle === 10));
  assert.equal(branch.experiment.field, 'predictor');
  assert.deepEqual(analyzeTrace(run('HALT')), { findings: [], experiment: null });
  const fault = analyzeTrace(run('LD R1, [R0 + 64]\nHALT'));
  assert.equal(fault.findings[0].kind, 'Program fault');
  assert.equal(fault.experiment, null);
});

test('an address fault preserves older effects and prevents younger commits', () => {
  const trace = run('MOV R1, -1\nST [R0+2], R1\nLD R2, [R1]\nMOV R3, 21\nHALT\n');
  assert.equal(trace.outcome, 'fault');
  assert.equal(trace.verified, true);
  assert.equal(finish(trace).architecture.faultPc, 2);
  assert.equal(finish(trace).architecture.memory[2], 0xffffffff);
  assert.equal(finish(trace).architecture.registers[3], 0);
  const noHalt = run('MOV R1, 42\n');
  assert.equal(noHalt.outcome, 'fault');
  assert.equal(noHalt.verified, true);
  assert.equal(finish(noHalt).architecture.registers[1], 42);
});

test('invalid syntax reports its source line and invalid configuration reports its range', () => {
  for (const input of ['\nADD R8, R1, R2', '\nBEQ R1, R2, missing', '\nLD R1, [R0 + -4]', '\nHALT ,']) {
    const result = spawnSync(binary, [], { input, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^Line 2:/);
  }
  const result = spawnSync(binary, ['--issue-width', '8'], { input: 'HALT', encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /issue width must be between 1 and 4/);
});

test('repeated remapping, wraparound, ignored R0 writes, and a wide frontend stay deterministic', () => {
  const program = ['MOV R0, 22', 'MOV R1, 2147483647',
    ...Array.from({ length: 65 }, () => 'ADDI R1, R1, 1'), 'HALT'].join('\n');
  const flags = ['--fetch-width', '4', '--decode-width', '4', '--rob-size', '40', '--cycles', '384'];
  const first = raw(program, flags);
  assert.equal(first, raw(program, flags));
  const trace = JSON.parse(first);
  assert.equal(trace.verified, true);
  assert.equal(finish(trace).architecture.registers[0], 0);
  assert.equal(finish(trace).architecture.registers[1], 2147483712);
  assert.equal(finish(trace).physical.filter(register => register.live).length, 8);
});

test('bounded execution returns a reproducible partial trace for an infinite branch', () => {
  const trace = run('loop: BEQ R0, R0, loop', '--cycles', '24', '--predictor', 'taken');
  assert.equal(trace.outcome, 'cycle-limit');
  assert.equal(trace.verified, null);
  assert.equal(trace.snapshots.length, 25);
});

test('precompiled C samples run with the compiler offline and agree on the return value', () => {
  const programs = JSON.parse(readFileSync(new URL('../web/cycle-samples.json', import.meta.url), 'utf8'));
  for (const program of programs) {
    assert.deepEqual(program.variants.map(variant => variant.enabled), [false, true]);
    const values = program.variants.map(variant => {
      const trace = run(variant.asm, '--cycles', '512');
      assert.equal(trace.verified, true);
      return finish(trace).architecture.registers[7];
    });
    assert.deepEqual(values, program.id === 'arithmetic' ? [34, 34] : [48, 48]);
  }
});
