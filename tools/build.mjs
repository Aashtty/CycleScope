import { cp, mkdir, stat } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const dist = new URL('dist/', root);
await mkdir(new URL('out/', dist), { recursive: true });
for (const path of ['web/', 'samples/', 'docs/', 'lib/', 'server.mjs', 'out/cyclescope']) {
  await cp(new URL(path, root), new URL(path, dist), { recursive: path.endsWith('/') });
}
await mkdir(new URL('compiler/', dist), { recursive: true });
await cp(new URL('compiler/closed-filesystem.json', root), new URL('compiler/closed-filesystem.json', dist));
try {
  await cp(new URL('out/cyclescope-lower', root), new URL('out/cyclescope-lower', dist));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const binary = await stat(new URL('out/cyclescope', dist));
if (!(binary.mode & 0o111)) throw new Error('Production simulator must be executable');
console.log('Built CycleScope in dist/. Start it with npm start.');
