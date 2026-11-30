import net from 'node:net';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGKILL');
  }
}

/**
 * Spawn a server with node itself (no shell, so the PID we kill is the real one)
 * and wait until `readyPath` answers 200. stop() always ends the process tree.
 */
export async function startServer({ command, args, port, cwd, env = process.env, readyPath = '/', timeoutMs = 60000, logFile }) {
  const out = logFile ? fs.openSync(logFile, 'a') : 'ignore';
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', out, out], windowsHide: true });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const onExit = () => killTree(child);
  process.once('exit', onExit);

  const baseUrl = `http://127.0.0.1:${port}`;
  const stop = async () => {
    process.off('exit', onExit);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await Promise.race([exited, delay(2000)]);
      killTree(child);
      await Promise.race([exited, delay(2000)]);
    }
    if (typeof out === 'number') fs.closeSync(out);
  };

  const deadline = Date.now() + timeoutMs;
  let early;
  exited.then((r) => (early = r));
  while (Date.now() < deadline) {
    if (early) {
      await stop();
      throw new Error(`server exited before becoming ready (code ${early.code}, signal ${early.signal})`);
    }
    try {
      const res = await fetch(baseUrl + readyPath, { signal: AbortSignal.timeout(2000) });
      await res.arrayBuffer();
      if (res.status === 200) return { baseUrl, port, pid: child.pid, stop };
    } catch {
      // not listening yet
    }
    await delay(250);
  }
  await stop();
  throw new Error(`server did not become ready within ${timeoutMs} ms`);
}
