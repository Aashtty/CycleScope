import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const base = new URL('./', import.meta.url);
const binary = fileURLToPath(new URL('out/cyclescope', base));
const catalog = JSON.parse(await readFile(new URL('samples/catalog.json', base), 'utf8'));
const samples = await Promise.all(catalog.map(async sample => ({
  ...sample,
  source: await readFile(new URL('samples/' + sample.file, base), 'utf8'),
})));
const assets = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['web/app.js', 'text/javascript; charset=utf-8']],
  ['/icons.js', ['web/icons.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['web/favicon.svg', 'image/svg+xml']],
  ['/model.md', ['docs/model.md', 'text/plain; charset=utf-8']],
]);
const options = {
  fetchWidth: 'fetch-width', decodeWidth: 'decode-width', issueWidth: 'issue-width',
  retireWidth: 'retire-width', robSize: 'rob-size', queueSize: 'queue-size',
  aluLatency: 'alu-latency', mulLatency: 'mul-latency', branchLatency: 'branch-latency',
  hitLatency: 'hit-latency', missLatency: 'miss-latency', cycles: 'cycles', predictor: 'predictor',
  aluUnits: 'alu-units', mulUnits: 'mul-units', memoryUnits: 'memory-units', branchUnits: 'branch-units',
  controlUnits: 'control-units',
};

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function engine(source, config) {
  const args = Object.entries(config).flatMap(([key, value]) => ['--' + options[key], String(value)]);
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: 10_000, maxBuffer: 48 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else reject(Object.assign(new Error(
        error.code === 2 ? stderr.trim() : 'The native simulator could not complete the run.'
      ), { status: error.code === 2 ? 400 : 500 }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(source);
  });
}

async function simulate(request, response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 64 * 1024) {
      json(response, 413, { error: 'Request exceeds 64 KiB.' });
      return;
    }
    chunks.push(chunk);
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return json(response, 400, { error: 'Expected a JSON request.' });
  }
  const { source, config = {} } = payload ?? {};
  if (typeof source !== 'string' || Buffer.byteLength(source) > 32768 ||
      !config || typeof config !== 'object' || Array.isArray(config)) {
    return json(response, 400, { error: 'Provide a source string up to 32 KiB and a configuration object.' });
  }
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(options, key) ||
        (key === 'predictor' ? typeof value !== 'string' : !Number.isSafeInteger(value))) {
      return json(response, 400, { error: 'Invalid configuration field ' + key });
    }
  }
  try {
    json(response, 200, await engine(source, config));
  } catch (error) {
    json(response, error.status ?? 500, { error: error.message });
  }
}

const server = createServer(async (request, response) => {
  const path = request.url?.split('?')[0];
  if (request.method === 'POST' && path === '/api/simulate') return simulate(request, response);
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
