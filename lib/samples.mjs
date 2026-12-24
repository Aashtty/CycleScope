import { readFile } from 'node:fs/promises';

export async function loadSamples() {
  const directory = new URL('../samples/', import.meta.url);
  const catalog = JSON.parse(await readFile(new URL('catalog.json', directory), 'utf8'));
  return Promise.all(catalog.map(async sample => ({
    ...sample,
    source: await readFile(new URL(sample.file, directory), 'utf8'),
  })));
}
