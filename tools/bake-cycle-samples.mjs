import { readFile, writeFile } from 'node:fs/promises';
import { compileCycle } from '../lib/cycle-api.mjs';

const samples = [];
for (const [id, title] of [['arithmetic', 'Integer arithmetic'], ['array-loop', 'Array loop and branch']]) {
  const source = await readFile(new URL('../samples/c/' + id + '.c', import.meta.url), 'utf8');
  samples.push({ id, title, source, ...await compileCycle(source) });
}
await writeFile(new URL('../web/cycle-samples.json', import.meta.url), JSON.stringify(samples) + '\n');
