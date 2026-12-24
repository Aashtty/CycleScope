import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const target = 'x86_64-unknown-linux-gnu';
const cpus = new Set(['haswell', 'skylake', 'znver2']);
const levels = new Set(['O0', 'O1', 'O2', 'O3']);
const clang = process.env.CLANG || 'clang';
const mca = process.env.LLVM_MCA || 'llvm-mca';
const overlay = fileURLToPath(new URL('closed-filesystem.json', import.meta.url));

export class LabError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function tool(binary, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      timeout: 4500, killSignal: 'SIGKILL', maxBuffer: 420 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: 'C' },
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr });
      if (error.code === 'ENOENT') return reject(new LabError(503, binary + ' is unavailable on the compiler worker.'));
      if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return reject(new LabError(422, 'The compiler or analyzer reached its time or output limit. Try a smaller kernel.'));
      }
      reject(new LabError(422, stderr.trim().slice(0, 6500) || 'LLVM could not process this input.'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

let versions;
export function toolchain() {
  versions ??= Promise.all([clang, mca].map(binary =>
    tool(binary, ['--version']).then(({ stdout }) => stdout.trim().split('\n')[0], () => null)));
  return versions.then(([clangVersion, mcaVersion]) => ({ clang: clangVersion, mca: mcaVersion, target }));
}

export function parseRemarks(stderr) {
  return stderr.split('\n').flatMap(line => {
    const match = /^<stdin>:(\d+):(\d+): remark: (.+) \[-Rpass(-missed|-analysis)?=([^\]]+)\]$/.exec(line);
    if (!match) return [];
    const [, row, column, message, kind, pass] = match;
    return [{ line: Number(row), column: Number(column), message, pass,
      kind: kind === '-missed' ? 'Missed' : kind === '-analysis' ? 'Analysis' : 'Applied' }];
  }).slice(0, 120);
}

export function extractBlocks(assembly) {
  // Clang emits APP/NO_APP around user assembly. Only analyze compiler-generated instructions.
  if (/^\s*#APP\b/m.test(assembly)) return [];
  const blocks = [];
  let name;
  let line = null;
  let loop = false;
  let ops = [];
  const flush = () => {
    if (ops.length && ops.length <= 128 && blocks.length < 64) {
      blocks.push({ id: blocks.length, function: name, loop, line: ops.find(op => op.line)?.line ?? null, ops });
    }
    ops = [];
  };
  for (const raw of assembly.split('\n')) {
    const text = raw.trim();
    const start = /^([\w.$]+):\s*#\s*@/.exec(text);
    if (start) {
      flush();
      name = start[1];
      line = null;
      loop = false;
      continue;
    }
    if (!name) continue;
    if (/^\.size\b/.test(text) || /^\.cfi_endproc\b/.test(text)) {
      flush();
      name = null;
      continue;
    }
    if (/^\.LBB[\w.$]+:|^#\s*%bb\./.test(text)) {
      flush();
      loop = /Loop Header|in Loop:/.test(text);
      continue;
    }
    if (/^#\s*(?:(?:=>)?\s*This .*Loop Header|in Loop:)/.test(text)) { loop = true; continue; }
    const location = /^\.loc\s+\d+\s+(\d+)/.exec(text);
    if (location) { line = Number(location[1]) || null; continue; }
    const instruction = text.split('#', 1)[0].trim();
    if (/^(?:j\w+|call\w*|ret\w*|loop\w*|syscall|sysenter|int\w*|ud2|hlt)\b/i.test(instruction)) {
      flush();
      loop = false;
    } else if (/^[a-z][a-z\d.]*[ \t]*[a-z\d_%$.,()+*:\-@ \t]*$/i.test(instruction)) {
      ops.push({ text: instruction, line });
    }
  }
  flush();
  return blocks;
}

async function compile(source, cpu, level) {
  const common = ['--target=' + target, '-march=' + cpu, '-' + level, '-fno-crash-diagnostics',
    '-fno-color-diagnostics', '-o', '-', '-'];
  const ir = await tool(clang, ['-x', 'c', '-std=c17', '-ffreestanding', '-fno-builtin', '-nostdinc',
    '-ivfsoverlay', overlay, '-gline-tables-only', '-fdebug-compilation-dir=.', '-fno-caret-diagnostics',
    '-Rpass=.*', '-Rpass-missed=.*', '-Rpass-analysis=.*', '-S', '-emit-llvm', ...common], source);
  const assembly = await tool(clang, ['-x', 'ir', '-Xclang', '-disable-llvm-passes', '-S', ...common], ir.stdout);
  const blocks = extractBlocks(assembly.stdout);
  return {
    level, ir: ir.stdout, assembly: assembly.stdout, remarks: parseRemarks(ir.stderr),
    diagnostics: ir.stderr.split('\n').filter(line => /warning:/.test(line)).slice(0, 10),
    blocks,
  };
}

export function parseMca(output) {
  const metrics = {};
  for (const [field, label] of Object.entries({ iterations: 'Iterations', instructions: 'Instructions',
    cycles: 'Total Cycles', uops: 'Total uOps', ipc: 'IPC', blockThroughput: 'Block RThroughput' })) {
    const match = new RegExp('^' + label + ':\\s+([\\d.]+)', 'm').exec(output);
    if (match) metrics[field] = Number(match[1]);
  }
  if (!Number.isFinite(metrics.blockThroughput)) throw new LabError(502, 'LLVM MCA returned an incomplete timing summary.');
  const resources = new Map([...output.matchAll(/^\[(\d+(?:\.\d+)?)\]\s+-\s+([^\n]+)/gm)]
    .map(([, index, name]) => [index, name.trim()]));
  const pressure = /Resource pressure per iteration:[ \t]*\n([^\n]+)\n([^\n]+)/.exec(output);
  const ports = pressure ? [...pressure[1].matchAll(/\[([\d.]+)\]/g)].map(([, index], column) => ({
    name: resources.get(index) ?? 'Resource ' + index,
    value: Number(pressure[2].trim().split(/\s+/)[column]) || 0,
  })).filter(port => port.value > 0).sort((a, b) => b.value - a.value) : [];
  const timeline = output.split('Timeline view:')[1]?.split('Average Wait times')[0].trimEnd() ?? '';
  return { metrics, ports, timeline, raw: output };
}

export async function runLab(payload) {
  const { action, source, cpu, levelA, levelB, level, block } = payload ?? {};
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 16 * 1024 || !cpus.has(cpu)) {
    throw new LabError(400, 'Enter a self-contained C kernel up to 16 KiB and choose a supported CPU.');
  }
  if (action === 'compile' && levels.has(levelA) && levels.has(levelB) && levelA !== levelB) {
    // Sequential variants bound the number of compiler subprocesses per request.
    const first = await compile(source, cpu, levelA);
    const second = await compile(source, cpu, levelB);
    return { toolchain: await toolchain(), cpu, variants: [first, second] };
  }
  if (action === 'analyze' && levels.has(level) && Number.isInteger(block) && block >= 0 && block < 64) {
    const { blocks } = await compile(source, cpu, level);
    const selected = blocks[block];
    if (!selected) throw new LabError(400, 'Choose a block generated by this compilation.');
    const { stdout, stderr } = await tool(mca, ['-mtriple=' + target, '-mcpu=' + cpu, '-iterations=12',
      '-timeline', '-timeline-max-iterations=2', '-timeline-max-cycles=70', '-bottleneck-analysis'],
    selected.ops.map(op => op.text).join('\n') + '\n');
    return { ...parseMca(stdout), warnings: stderr.trim(), block: selected.id };
  }
  throw new LabError(400, 'Choose two different optimization levels or select a generated block.');
}
