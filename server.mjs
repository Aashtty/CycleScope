import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { loadSamples } from './lib/samples.mjs';
import simulate from './lib/simulate.mjs';
import compilerApi from './lib/compiler-api.mjs';
import cycleApi from './lib/cycle-api.mjs';

const base = new URL('./', import.meta.url);
const samples = await loadSamples();
const assets = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['web/app.js', 'text/javascript; charset=utf-8']],
  ['/analysis.js', ['web/analysis.js', 'text/javascript; charset=utf-8']],
  ['/cycle-c.js', ['web/cycle-c.js', 'text/javascript; charset=utf-8']],
  ['/cycle-samples.json', ['web/cycle-samples.json', 'application/json; charset=utf-8']],
  ['/compiler.js', ['web/compiler.js', 'text/javascript; charset=utf-8']],
  ['/icons.js', ['web/icons.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['web/favicon.svg', 'image/svg+xml']],
  ['/model.md', ['docs/model.md', 'text/plain; charset=utf-8']],
  ['/compiler.md', ['docs/c-to-cycle.md', 'text/plain; charset=utf-8']],
]);

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  const path = request.url?.split('?')[0];
  if (path === '/api/simulate') return simulate(request, response);
  if (path === '/api/cycle-compile') return cycleApi(request, response);
  if (path === '/api/compiler') return compilerApi(request, response);
  if (request.method === 'GET' && path === '/api/samples') return json(response, 200, samples);
  if (request.method === 'GET' && assets.has(path)) {
    const [file, type] = assets.get(path);
    try {
      const content = await readFile(new URL(file, base));
      response.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
      return response.end(content);
    } catch {
      return json(response, 404, { error: 'Asset unavailable.' });
    }
  }
  json(response, 404, { error: 'Route not found.' });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  const label = host.includes(':') ? '[' + host + ']' : host;
  console.log('CycleScope listening at http://' + label + ':' + server.address().port);
});
