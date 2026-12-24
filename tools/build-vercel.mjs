import { chmod, cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { loadSamples } from '../lib/samples.mjs';

const root = new URL('../', import.meta.url);
const output = new URL('.vercel/output/', root);
const assets = new URL('static/', output);
const simulator = new URL('functions/api/simulate.func/', output);
const compiler = new URL('functions/api/compiler.func/', output);
const binary = new URL('out/cyclescope', simulator);

if (process.env.VERCEL === '1' && process.platform !== 'linux') {
  throw new Error('Build this native deployment on Vercel from source or on a compatible Linux host.');
}
if (process.arch !== 'x64' && process.arch !== 'arm64') {
  throw new Error('CycleScope requires a Vercel-compatible x64 or ARM64 build host.');
}

const samples = await loadSamples();
await rm(output, { recursive: true, force: true });
await mkdir(new URL('out/', simulator), { recursive: true });
await mkdir(new URL('lib/', simulator), { recursive: true });
await mkdir(new URL('lib/', compiler), { recursive: true });
await Promise.all([
  cp(new URL('web/', root), assets, { recursive: true }),
  cp(new URL('out/cyclescope', root), binary),
  cp(new URL('lib/simulate.mjs', root), new URL('lib/simulate.mjs', simulator)),
  cp(new URL('lib/compiler-api.mjs', root), new URL('lib/compiler-api.mjs', compiler)),
]);
await chmod(binary, 0o755);

async function json(file, data) {
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

await Promise.all([
  cp(new URL('docs/model.md', root), new URL('model.md', assets)),
  cp(new URL('docs/compiler-lab.md', root), new URL('compiler.md', assets)),
  json(new URL('samples.json', assets), samples),
  json(new URL('.vc-config.json', simulator), {
    runtime: 'nodejs24.x',
    handler: 'lib/simulate.mjs',
    launcherType: 'Nodejs',
    architecture: process.arch === 'arm64' ? 'arm64' : 'x86_64',
    shouldAddHelpers: false,
    supportsResponseStreaming: true,
    maxDuration: 15,
  }),
  json(new URL('.vc-config.json', compiler), {
    runtime: 'nodejs24.x',
    handler: 'lib/compiler-api.mjs',
    launcherType: 'Nodejs',
    architecture: process.arch === 'arm64' ? 'arm64' : 'x86_64',
    shouldAddHelpers: false,
    supportsResponseStreaming: true,
    maxDuration: 30,
  }),
]);

await json(new URL('config.json', output), {
  version: 3,
  routes: [
    { src: '^/$', dest: '/index.html' },
    { src: '^/api/samples$', dest: '/samples.json' },
    { handle: 'filesystem' },
  ],
  overrides: {
    'model.md': { contentType: 'text/plain; charset=utf-8' },
    'compiler.md': { contentType: 'text/plain; charset=utf-8' },
  },
});

console.log('Built the Vercel deployment in .vercel/output/.');
if (process.platform !== 'linux') {
  console.log('This package uses a local executable. Deploy from source so Vercel builds its Linux executable.');
}
