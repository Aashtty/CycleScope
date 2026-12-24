import { once } from 'node:events';
import { startWorker } from '../compiler/server.mjs';
import { toolchain } from '../compiler/llvm.mjs';

const tools = await toolchain();
if (!tools.clang) throw new Error('Clang was not found. Set CLANG to its executable path.');
if (!tools.mca) console.warn('llvm-mca was not found. Set LLVM_MCA to enable block analysis.');

const worker = startWorker({ host: '127.0.0.1', port: 0 });
await once(worker, 'listening');
process.env.LLVM_WORKER_URL = 'http://127.0.0.1:' + worker.address().port;
await import('../server.mjs');
