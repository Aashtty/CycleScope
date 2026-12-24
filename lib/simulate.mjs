import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const binary = fileURLToPath(new URL('../out/cyclescope', import.meta.url));
const options = {
  fetchWidth: 'fetch-width', decodeWidth: 'decode-width', issueWidth: 'issue-width',
  retireWidth: 'retire-width', robSize: 'rob-size', queueSize: 'queue-size',
  aluLatency: 'alu-latency', mulLatency: 'mul-latency', branchLatency: 'branch-latency',
  hitLatency: 'hit-latency', missLatency: 'miss-latency', cycles: 'cycles', predictor: 'predictor',
  aluUnits: 'alu-units', mulUnits: 'mul-units', memoryUnits: 'memory-units', branchUnits: 'branch-units',
  controlUnits: 'control-units',
};
const jsonHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function errorResponse(response, status, error) {
  response.writeHead(status, jsonHeaders);
  response.end(JSON.stringify({ error }));
}

function engine(source, config) {
  const args = Object.entries(config).flatMap(([key, value]) => ['--' + options[key], String(value)]);
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      timeout: 10_000, maxBuffer: 48 * 1024 * 1024, encoding: 'buffer',
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else reject(Object.assign(new Error(
        error.code === 2 ? stderr.toString('utf8').trim() : 'The native simulator could not complete the run.'
      ), { status: error.code === 2 ? 400 : 500 }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(source);
  });
}

function* responseChunks(bytes) {
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.subarray(offset, offset + chunkSize);
  }
}

export default async function simulate(request, response) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return errorResponse(response, 405, 'Use POST to run a simulation.');
  }
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > 64 * 1024) return errorResponse(response, 413, 'Request exceeds 64 KiB.');
      chunks.push(chunk);
    }
  } catch {
    if (!response.destroyed) errorResponse(response, 400, 'Unable to read the request body.');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return errorResponse(response, 400, 'Expected a JSON request.');
  }
  const { source, config = {} } = payload ?? {};
  if (typeof source !== 'string' || Buffer.byteLength(source) > 32768 ||
      !config || typeof config !== 'object' || Array.isArray(config)) {
    return errorResponse(response, 400, 'Provide a source string up to 32 KiB and a configuration object.');
  }
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(options, key) ||
        (key === 'predictor' ? typeof value !== 'string' : !Number.isSafeInteger(value))) {
      return errorResponse(response, 400, 'Invalid configuration field ' + key);
    }
  }

  let trace;
  try {
    trace = await engine(source, config);
  } catch (error) {
    return errorResponse(response, error.status ?? 500, error.message);
  }

  if (response.destroyed) return;
  // Send only a completed engine run, then stream it past Vercel's buffered response limit.
  response.writeHead(200, jsonHeaders);
  await pipeline(Readable.from(responseChunks(trace)), response).catch(() => {});
}
