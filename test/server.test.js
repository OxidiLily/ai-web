// Runs a temp copy of the real server. Needs `npm install` in server/. Run: node --test test/server.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const repo = path.join(__dirname, '..');
const PORT = 9871;
const URL_ = `ws://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let root, ws, outside, proc, output = '';

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
  const srv = path.join(root, 'srv');
  ws = path.join(root, 'ws');
  outside = path.join(root, 'outside');
  for (const d of [srv, ws, outside]) fs.mkdirSync(d);
  for (const f of fs.readdirSync(path.join(repo, 'server'))) {
    if (f.endsWith('.js') || f === 'tool-catalogue.json') fs.copyFileSync(path.join(repo, 'server', f), path.join(srv, f));
  }
  const NODE_PATH = [path.join(repo, 'server', 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  proc = spawn('node', [path.join(srv, 'server.js'), '--unrestricted-not', ws], { env: { ...process.env, WTL_PORT: String(PORT), NODE_PATH } });
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  for (let i = 0; i < 100 && !output.includes('listening'); i++) await sleep(50);
});

test.after(() => {
  proc.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

const open = origin => new Promise(res => {
  const c = new WebSocket(URL_, origin ? { headers: { Origin: origin } } : undefined);
  c.onopen = () => res(c);
  c.onerror = () => res(null);
});

async function call(type, payload) {
  const c = await open();
  const res = await new Promise(resolve => {
    c.onmessage = e => { const m = JSON.parse(e.data); if (m.id === 'x') resolve(m); };
    c.send(JSON.stringify({ id: 'x', type, payload }));
  });
  c.close();
  return res;
}

const file = (name, content) => {
  const p = path.join(ws, name);
  if (content !== undefined) fs.writeFileSync(p, content);
  return p;
};

test('a flag before the folder is not read as the workspace', () => {
  assert.doesNotMatch(output, /CLI workspace path not valid/);
});

test('only our extension and non-browser clients may connect', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'extension', 'manifest.json'), 'utf-8'));
  assert.ok(manifest.key, 'manifest needs a key so the extension id is stable');
  const hex = require('crypto').createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  const id = [...hex].map(h => 'abcdefghijklmnop'[parseInt(h, 16)]).join('');
  for (const [origin, allowed] of [
    [`chrome-extension://${id}`, true], [null, true], ['chrome-extension://someotherextension', false],
    ['http://localhost:3000', false], ['null', false]
  ]) {
    const c = await open(origin);
    assert.strictEqual(Boolean(c), allowed, String(origin));
    if (c) c.close();
  }
});

test('a folder with content needs recursive: true to be deleted', async () => {
  fs.mkdirSync(path.join(ws, 'src'));
  file('src/a', 'a');
  const res = await call('delete_file', { path: 'src' });
  assert.strictEqual(res.payload.code, 'NOT_EMPTY');
  assert.ok(fs.existsSync(path.join(ws, 'src', 'a')));
  await call('delete_file', { path: 'src', recursive: true });
  assert.ok(!fs.existsSync(path.join(ws, 'src')));
});

test('nothing is written outside through a junction', async () => {
  fs.symlinkSync(outside, path.join(ws, 'link'), 'junction');
  const res = await call('write_file', { path: 'link/new/x.txt', content: 'x' });
  assert.strictEqual(res.payload.code, 'SYMLINK_OUTSIDE');
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

test('nested new folders inside the workspace still work', async () => {
  const res = await call('write_file', { path: 'a/b/c.txt', content: 'x' });
  assert.strictEqual(res.type, 'result');
});

test('edit_file and apply_patch refuse to delete text when the new text is missing', async () => {
  file('e.txt', 'keep DROP keep');
  for (const [type, payload] of [
    ['edit_file', { path: 'e.txt', old_text: 'DROP', new_string: 'NEW' }],
    ['apply_patch', { path: 'e.txt', edits: [{ old_text: 'DROP', new_string: 'NEW' }] }]
  ]) assert.strictEqual((await call(type, payload)).payload.code, 'INVALID_PARAM');
  assert.strictEqual(fs.readFileSync(file('e.txt'), 'utf-8'), 'keep DROP keep');
  await call('edit_file', { path: 'e.txt', old_text: 'DROP ', new_text: '' }); // an explicit empty string still deletes
  assert.strictEqual(fs.readFileSync(file('e.txt'), 'utf-8'), 'keep keep');
});

test('replace_all replaces every match when only trailing spaces differ', async () => {
  file('r.txt', 'a  \nb\na  \nb\n');
  const res = await call('edit_file', { path: 'r.txt', old_text: 'a\nb', new_text: 'z', replace_all: true });
  assert.strictEqual(res.payload.replaced, 2);
  assert.strictEqual(fs.readFileSync(file('r.txt'), 'utf-8'), 'z\nz\n');
});

test('read_file_lines returns numbered lines', async () => {
  file('n.txt', 'one\ntwo\nthree');
  const res = await call('read_file_lines', { path: 'n.txt', start_line: 2, end_line: 3 });
  assert.strictEqual(res.payload.content, '2: two\n3: three');
});

test('open_app and close_app cannot smuggle a second command', async () => {
  for (const [type, app] of [['close_app', 'nope-wb"&echo INJECTED&"'], ['open_app', 'nope-wb&rem']]) {
    assert.strictEqual((await call(type, { app })).payload.code, 'INVALID_PARAM');
  }
});

test('a "null" message does not stop the server', async () => {
  const c = await open();
  c.send('null');
  await sleep(300);
  assert.strictEqual(proc.exitCode, null);
  c.close();
});
