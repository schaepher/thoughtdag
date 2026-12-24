#!/usr/bin/env node
// The proxy on loopback answers only to this machine's own names (plus an
// explicit reverse-proxy allowlist): a page that points its domain at
// 127.0.0.1 (DNS rebinding) arrives with that domain in Host and is turned
// away before any route runs. A gateway entry opts its host in by name.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request, createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function startServer(trustedHosts) {
  const port = await freePort();
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', THOUGHTDAG_TRUSTED_HOSTS: trustedHosts },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const get = (host) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/models', headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end();
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.mjs start timeout')), 10000);
      server.stdout.on('data', (d) => { if (String(d).includes('running on')) { clearTimeout(timer); resolve(); } });
      server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server.mjs exited with ${code}`)); });
    });
  } catch (e) {
    server.kill('SIGTERM');
    throw e;
  }
  return {
    server, port, get,
    stop: () => new Promise((resolve) => {
      if (server.exitCode !== null) return resolve();
      server.once('exit', () => resolve());
      server.kill('SIGTERM');
    }),
  };
}

let s = await startServer('');
try {
  for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`, `[::1]:${s.port}`, 'localhost']) assert.equal(await s.get(host), 200, host);
  for (const host of [`attacker.example:${s.port}`, 'attacker.example', `127.0.0.1.attacker.example:${s.port}`, `localhost.attacker.example:${s.port}`, 'thoughtdag.cxigua.top']) assert.equal(await s.get(host), 403, host);
  console.log('host guard: local names let in, other names (including an unconfigured proxy host) turned away');
} finally { await s.stop(); }

s = await startServer('thoughtdag.cxigua.top');
try {
  for (const host of ['thoughtdag.cxigua.top', 'thoughtdag.cxigua.top:443', 'THOUGHTDAG.CXIGUA.TOP:443']) assert.equal(await s.get(host), 200, host);
  for (const host of ['thoughtdag.cxigua.top.attacker.example', 'attacker.example', 'thoughtdag.cxigua.top:443.attacker.example']) assert.equal(await s.get(host), 403, host);
  console.log('host guard: a configured reverse-proxy host (with or without a port) is let in; lookalikes stay out');
} finally { await s.stop(); }
