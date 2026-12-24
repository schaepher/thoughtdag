#!/usr/bin/env node
// The trace dialog's JSON call table works for every runtime's tool call,
// not just Codex's exec_command: a JSON object becomes key/value rows, a
// JSON array index/value rows, nested values stay one JSON cell, and plain
// text (or a JSON scalar) stays text.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'tdag-trace-json-'));
const out = join(tmp, 'rows.mjs');
await build({
  entryPoints: [join(ROOT, 'src/lib/tool-call-json.ts')],
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
});
const { jsonCallRows } = await import(pathToFileURL(out).href);
try {
  const dshBash = jsonCallRows(JSON.stringify({ command: 'ls -la', workdir: '/w' }));
  assert.deepEqual(dshBash, [['command', 'ls -la'], ['workdir', '/w']], 'DSH bash arguments become rows');
  const nested = jsonCallRows(JSON.stringify({ cmd: 'x', env: { FOO: 'bar', N: 3 } }));
  assert.deepEqual(nested, [['cmd', 'x'], ['env', '{\n  "FOO": "bar",\n  "N": 3\n}']], 'nested values stay one JSON cell');
  assert.deepEqual(jsonCallRows(JSON.stringify(['a', 1])), [['[0]', 'a'], ['[1]', '1']], 'arrays become index rows');
  assert.equal(jsonCallRows('npm test'), null, 'plain text is not a table');
  assert.equal(jsonCallRows('"just a string"'), null, 'a JSON string is not a table');
  assert.equal(jsonCallRows('42'), null, 'a JSON number is not a table');
  assert.equal(jsonCallRows('{}'), null, 'an empty object is not a table');
  assert.equal(jsonCallRows('[]'), null, 'an empty array is not a table');
  assert.equal(jsonCallRows(''), null, 'empty content is not a table');
  console.log('ok  trace JSON table: every runtime call content that is JSON becomes rows');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
