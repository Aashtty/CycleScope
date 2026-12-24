import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCycle } from '../lib/cycle-api.mjs';

const directory = await mkdtemp(join(tmpdir(), 'cyclescope-native-'));
try {
  const files = ['arithmetic.c', 'array-loop.c'];
  const cases = await Promise.all(files.map(name => readFile(new URL('../samples/c/' + name, import.meta.url), 'utf8')));
  cases.push('int kernel(void) { int x=4; while (x != 0) x=x-1; return x; }');
  cases.push('int kernel(void) { int a=3; int b=4; for(int i=0;i<3;++i) { int t=a; a=b; b=t; } return a-b; }');
  cases.push('int kernel(void) { int t=2; int a=t+1,b=t+2,c=t+3,d=t+4,e=t+5,f=t+6; return (a*b)+(c*d)+(e*f); }');
  await writeFile(join(directory, 'oracle.c'), '#include <stdio.h>\nextern int kernel(void);\nint main(void) { printf("%u\\n", (unsigned)kernel()); }\n');
  for (const [index, source] of cases.entries()) {
    await writeFile(join(directory, 'kernel.c'), source);
    const oracle = join(directory, 'oracle');
    execFileSync(process.env.CLANG || 'clang', ['-fwrapv', join(directory, 'kernel.c'), join(directory, 'oracle.c'), '-o', oracle]);
    const expected = Number(execFileSync(oracle, { encoding: 'utf8' }).trim());
    const { variants } = await compileCycle(source);
    for (const variant of variants) {
      const trace = JSON.parse(execFileSync('./out/cyclescope', ['--cycles', '512'], { input: variant.asm, maxBuffer: 48*1024*1024 }));
      assert.equal(trace.verified, true);
      const final = trace.snapshots.at(-1);
      assert.equal(final.architecture.registers[7], expected);
      assert.ok(!final.architecture.fault);
      console.log('Trusted fixture', index + 1, variant.enabled ? 'pass on' : 'pass off', 'R7', expected,
        'cycles', final.cycle, 'stalls', final.metrics.stallCycles, 'misses', final.metrics.cacheMisses);
    }
  }
  await assert.rejects(compileCycle('int kernel(void){int a=3;return a/2;}'), /Unsupported C operator/);
  await assert.rejects(compileCycle('int kernel(void){return 12/3;}'), /Unsupported C operator/);
  await assert.rejects(compileCycle('int kernel(void){return sizeof(int);}'), /Unsupported C construct/);
} finally { await rm(directory, { recursive: true, force: true }); }
