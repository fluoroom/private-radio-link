import { spawn } from 'node:child_process';
import process from 'node:process';

/** Run Vite and the signaling server together during development. */

const children = new Set();
let stopping = false;

function run(label, command, args) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });
  children.add(child);
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (stopping) return;
    console.error(`[dev] ${label} exited (${signal ?? code}); shutting down.`);
    shutdown(code ?? 1);
  });
  return child;
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(code), 250).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('signaling', process.execPath, ['--watch', 'server/index.js']);
run('vite', process.execPath, ['node_modules/vite/bin/vite.js']);

console.log('[dev] station/client: http://localhost:5173   signaling: :8787');
