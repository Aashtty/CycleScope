import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { labJson, readLabBody } from './compiler-api.mjs';

const lower = fileURLToPath(new URL('../out/cyclescope-lower', import.meta.url));
const overlay = fileURLToPath(new URL('../compiler/closed-filesystem.json', import.meta.url));
const clangFlags = ['--target=x86_64-unknown-linux-gnu', '-x', 'c', '-std=c17', '-ffreestanding', '-nostdinc', '-fno-builtin', '-ivfsoverlay', overlay,
  '-gline-tables-only', '-fdebug-compilation-dir=.', '-fno-color-diagnostics', '-fno-caret-diagnostics',
  '-fno-crash-diagnostics', '-fwrapv', '-O0', '-Xclang', '-disable-O0-optnone', '-emit-llvm', '-S', '-o', '-', '-'];
let active = 0;

function run(program, args, source, maxBuffer = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { timeout: 2500, maxBuffer,
      env: { PATH: process.env.PATH, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === 'ENOENT') return reject(Object.assign(new Error('Local compiler unavailable. Build the LLVM lowerer or start from a precompiled sample.'), { status: 503 }));
      reject(Object.assign(new Error(stderr.trim() || 'Compiler time or output limit reached.'), { status: 422 }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(source);
  });
}

export async function compileCycle(source) {
  const clang = process.env.CLANG || 'clang';
  const astFlags = [...clangFlags.slice(0, -5), '-fsyntax-only', '-Xclang', '-ast-dump=json', '-'];
  const ast = await run(clang, astFlags, source, 1024 * 1024);
  await run(lower, ['--validate-c-ast'], ast);
  const ir = await run(clang, clangFlags, source);
  const variants = [];
  for (const enabled of [false, true]) {
    const flags = enabled ? ['--multiply-to-add'] : [];
    const asm = await run(lower, flags, ir);
    const view = await run(lower, [...flags, '--print-ir'], ir);
    variants.push({ enabled, asm, ir: view });
  }
  return { variants };
}

export default async function cycleApi(request, response) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return labJson(response, 405, { error: 'Use POST for the C compiler.' });
  }
  if (active >= 2) return labJson(response, 429, { error: 'Compiler busy. Try again shortly.' });
  active++;
  try {
    const { source } = await readLabBody(request) ?? {};
    if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 12 * 1024) {
      return labJson(response, 400, { error: 'Provide a C source string up to 12 KiB.' });
    }
    labJson(response, 200, await compileCycle(source));
  } catch (error) {
    if (!response.destroyed) labJson(response, error.status ?? 500, { error: error.message });
  } finally { active--; }
}
