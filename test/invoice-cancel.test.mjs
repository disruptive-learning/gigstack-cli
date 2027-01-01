import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const cli = new URL('../dist/cli.mjs', import.meta.url).pathname;
const original = '00000000-0000-4000-8000-000000000001';
const substitute = '00000000-0000-4000-8000-000000000002';

async function fixture(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ method: req.method, url: new URL(req.url, 'http://x'), body: text ? JSON.parse(text) : undefined });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: { uuid: original } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'invoices', 'cancel', original, ...args, '--json'], {
      env: {
        ...process.env,
        GIGSTACK_API_KEY: 'synthetic',
        GIGSTACK_API_BASE_URL: `http://127.0.0.1:${server.address().port}/v2`,
        GIGSTACK_TEAM: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { run, requests };
}

test('invoices cancel sends --replacement as substitution_uuid', async (t) => {
  const f = await fixture(t);
  const r = await f.run('--motive', '01', '--replacement', substitute, '--yes');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'DELETE');
  assert.equal(f.requests[0].url.pathname, `/v2/invoices/${original}`);
  assert.deepEqual(f.requests[0].body, { motive: '01', substitution_uuid: substitute });
});

test('invoices cancel without --replacement sends only the motive', async (t) => {
  const f = await fixture(t);
  const r = await f.run('--motive', '02', '--yes');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(f.requests[0].body, { motive: '02' });
});

test('invoices cancel refuses --replacement with another motive before calling the API', async (t) => {
  const f = await fixture(t);
  const r = await f.run('--motive', '02', '--replacement', substitute, '--yes');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout + r.stderr, /solo aplica con motivo 01/);
  assert.equal(f.requests.length, 0);
});
