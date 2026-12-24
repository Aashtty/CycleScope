import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { labJson, readLabBody } from '../lib/compiler-api.mjs';
import { runLab, toolchain } from './llvm.mjs';

const token = process.env.LLVM_WORKER_TOKEN;
const secret = Buffer.from('Bearer ' + (token ?? ''));
let active = 0;

const server = createServer(async (request, response) => {
  const path = request.url?.split('?')[0];
  if (request.method === 'GET' && path === '/health') {
    const tools = await toolchain();
    return labJson(response, tools.clang ? 200 : 503, tools);
  }
  if (request.method !== 'POST' || path !== '/compile') return labJson(response, 404, { error: 'Route not found.' });

  const auth = Buffer.from(request.headers.authorization ?? '');
  if (token && (auth.length !== secret.length || !timingSafeEqual(auth, secret))) {
    return labJson(response, 401, { error: 'LLVM worker authentication failed.' });
  }
  if (active >= 2) return labJson(response, 429, { error: 'The LLVM worker is busy. Try again shortly.' });
  active++;
  try {
    const body = await readLabBody(request);
    const result = await runLab(body);
    if (!response.destroyed) labJson(response, 200, result);
  } catch (error) {
    if (!response.destroyed) labJson(response, error.status ?? 500, {
      error: error.status ? error.message : 'The LLVM worker could not complete this request.',
    });
  } finally {
    active--;
  }
});
server.requestTimeout = 28_000;
export function startWorker({ host = process.env.HOST || '127.0.0.1', port = Number(process.env.PORT || 4020) } = {}) {
  if (!token && host !== '127.0.0.1' && host !== '::1') {
    throw new Error('Set LLVM_WORKER_TOKEN before exposing the compiler worker.');
  }
  return server.listen(port, host, () => {
    console.log('CycleScope LLVM worker listening on port ' + server.address().port);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) startWorker();
