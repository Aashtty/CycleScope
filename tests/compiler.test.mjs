import assert from 'node:assert/strict';
import test from 'node:test';
import { extractBlocks, parseMca, parseRemarks, runLab } from '../compiler/llvm.mjs';

test('Clang remarks retain pass, outcome and source location', () => {
  const diagnostics = '<stdin>:3:5: remark: vectorized loop (vectorization width: 8) [-Rpass=loop-vectorize]\n' +
    '<stdin>:4:2: remark: loop not vectorized [-Rpass-missed=loop-vectorize]\n';
  assert.deepEqual(parseRemarks(diagnostics), [
    { line: 3, column: 5, message: 'vectorized loop (vectorization width: 8)', pass: 'loop-vectorize', kind: 'Applied' },
    { line: 4, column: 2, message: 'loop not vectorized', pass: 'loop-vectorize', kind: 'Missed' },
  ]);
});

test('MCA regions stay inside compiler-generated straight-line blocks', () => {
  const code = [
    'kernel: # @kernel', '# %bb.0:', '.loc 1 2 4', 'movl %edi, %eax',
    '.Ltmp0:', 'addl $1, %eax', 'je .LBB0_1', '.LBB0_1: # =>This Inner Loop Header',
    '.loc 1 3 6', 'imull $3, %eax, %eax', 'retq', '.size kernel, .-kernel',
  ].join('\n');
  const blocks = extractBlocks(code);
  assert.deepEqual(blocks.map(block => [block.function, block.line, block.loop, block.ops.map(op => op.text)]), [
    ['kernel', 2, false, ['movl %edi, %eax', 'addl $1, %eax']],
    ['kernel', 3, true, ['imull $3, %eax, %eax']],
  ]);
  assert.deepEqual(extractBlocks(code + '\n#APP\n'), []);
});

test('parses reported LLVM MCA throughput and resource pressure', () => {
  const report = parseMca([
    'Iterations:        12', 'Instructions:      12', 'Total Cycles:      17', 'Total uOps:        12',
    'IPC:              0.71', 'Block RThroughput: 0.5',
    'Resources:', '[0]   - SKLDivider', '[1]   - SKLPort0',
    'Resource pressure per iteration:', '[0]     [1]', ' -      0.50', '',
    'Timeline view:', '[0,0] DeeER imull', '',
    'Average Wait times (based on the timeline view):',
  ].join('\n'));
  assert.deepEqual(report.metrics, { iterations: 12, instructions: 12, cycles: 17, uops: 12, ipc: 0.71, blockThroughput: 0.5 });
  assert.deepEqual(report.ports, [{ name: 'SKLPort0', value: 0.5 }]);
  assert.match(report.timeline, /DeeER/);
});

test('compiler service rejects arbitrary compile flags and unbounded input', async () => {
  await assert.rejects(runLab({ action: 'compile', source: 'int x;', cpu: '--help', levelA: 'O0', levelB: 'O2' }),
    error => error.status === 400);
  await assert.rejects(runLab({ action: 'analyze', source: 'int x;', cpu: 'haswell', level: 'O2', block: 500 }),
    error => error.status === 400);
});
