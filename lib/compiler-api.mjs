import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

export function labJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

export async function readLabBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 32 * 1024) throw Object.assign(new Error('Compiler Lab request exceeds 32 KiB.'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Expected a JSON request.'), { status: 400 }); }
}

export default async function compilerApi(request, response) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return labJson(response, 405, { error: 'Use POST to run Compiler Lab.' });
  }
  const base = process.env.LLVM_WORKER_URL;
  if (!base) return labJson(response, 503, { error: 'The LLVM worker is not connected. Start CycleScope with npm run dev:llvm locally. On Vercel, set the hosted worker URL and token, then redeploy.' });
  try {
    const body = await readLabBody(request);
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.LLVM_WORKER_TOKEN) headers.Authorization = 'Bearer ' + process.env.LLVM_WORKER_TOKEN;
    const upstream = await fetch(new URL('/compile', base), {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(23_000), redirect: 'error',
    });
    if (!upstream.headers.get('content-type')?.startsWith('application/json')) {
      return labJson(response, 502, { error: 'The LLVM worker returned an unexpected response.' });
    }
    response.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    await pipeline(Readable.fromWeb(upstream.body), response).catch(() => {});
  } catch (error) {
    if (!response.headersSent && !response.destroyed) labJson(response, error.status ?? 502, {
      error: error.status ? error.message : 'Could not reach the LLVM worker. Check its URL and health.',
    });
  }
}
