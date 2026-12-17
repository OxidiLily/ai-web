// Runs a temp copy of the real server. Needs `npm install` in server/. Run: node --test test/server.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const repo = path.join(__dirname, '..');
const PORT = 9871;
const URL_ = `ws://127.0.0.1:${PORT}/`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let root, ws, outside, srv, tokenFile, token = '', proc, output = '';

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
  srv = path.join(root, 'app', 'server'); // a folder of its own above the bridge, for the delete test
  ws = path.join(root, 'ws');
  outside = path.join(root, 'outside');
  const home = path.join(root, 'home'); // keeps the token file out of the real home folder
  for (const d of [srv, ws, outside, home]) fs.mkdirSync(d, { recursive: true });
  tokenFile = path.join(home, '.webbridge-token');
  fs.writeFileSync(path.join(srv, 'workspace.json'), JSON.stringify({ unrestricted: true })); // left by an old version
  // Any folder called "locked" behaves like one Windows will not let us open
  const preload = path.join(root, 'locked.js');
  fs.writeFileSync(preload, `const fs = require('fs'); const real = fs.readdirSync;
fs.readdirSync = (p, o) => { if (require('path').basename(String(p)) === 'locked') throw Object.assign(new Error('denied'), { code: 'EPERM' }); return real(p, o); };
// As on a system without cmd.exe
const cp = require('child_process'); const spawn = cp.spawn;
cp.spawn = (f, ...a) => spawn(f === 'cmd.exe' ? 'wb-no-such-program' : f, ...a);`);
  for (const f of fs.readdirSync(path.join(repo, 'server'))) {
    if (f.endsWith('.js')) fs.copyFileSync(path.join(repo, 'server', f), path.join(srv, f));
  }
  const NODE_PATH = [path.join(repo, 'server', 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  proc = spawn('node', ['-r', preload, path.join(srv, 'server.js'), '--unrestricted-not', ws], { env: { ...process.env, WTL_PORT: String(PORT), NODE_PATH, HOME: home, USERPROFILE: home } });
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  for (let i = 0; i < 100 && !output.includes('listening'); i++) await sleep(50);
  try { token = fs.readFileSync(tokenFile, 'utf-8').trim(); } catch (_) {}
});

test.after(() => {
  proc.kill();
  // a program left running by a test may still hold its folder for a moment
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

const open = (origin, key = token) => new Promise(res => {
  const c = new WebSocket(URL_ + (key ? `?token=${key}` : ''), origin ? { headers: { Origin: origin } } : undefined);
  c.onopen = () => res(c);
  c.onerror = () => res(null);
});

async function call(type, payload) {
  const gone = { type: 'closed', payload: {} };
  const c = await open();
  if (!c) return gone;
  const res = await new Promise(resolve => {
    c.onclose = () => resolve(gone);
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

test('the token is required, and the AI cannot read it', async () => {
  assert.ok(token.length >= 32);
  for (const key of ['', 'wrong', token.slice(1) + 'x']) assert.strictEqual(await open(null, key), null, key);
  assert.ok(output.includes(`?token=${token}`), 'the server shows the URL to paste');
  await call('set_unrestricted', { enabled: true });
  assert.strictEqual((await call('read_file', { path: tokenFile })).payload.code, 'PROTECTED_PATH');
  const found = await call('search_files', { path: path.dirname(tokenFile), query: token });
  assert.deepStrictEqual(found.payload.matches, []);
  await call('set_unrestricted', { enabled: false });
});

test('Global Access does not come back from a saved file', async () => {
  assert.strictEqual((await call('get_info', {})).payload.unrestricted, false);
});

test('git folders cannot be written, however the name is spelled', async () => {
  fs.mkdirSync(path.join(ws, '.git', 'hooks'), { recursive: true });
  file('.git/config', 'x');
  file('mine.txt', 'x');
  for (const [type, payload] of [
    ['write_file', { path: '.git/hooks/pre-commit', content: 'x' }],
    ['write_file', { path: '.GIT./hooks/pre-commit', content: 'x' }],
    ['create_file', { path: 'sub/.git/config', content: 'x' }],
    ['edit_file', { path: '.git/config', old_text: 'x', new_text: 'y' }],
    ['delete_file', { path: '.git/config' }],
    ['move_file', { source: 'mine.txt', destination: '.git/hooks/pre-push' }],
    ['copy_file', { source: 'mine.txt', destination: '.git/hooks/pre-push' }]
  ]) assert.strictEqual((await call(type, payload)).payload.code, 'PROTECTED_PATH', `${type} ${payload.path || payload.destination}`);
  assert.strictEqual((await call('read_file', { path: '.git/config' })).type, 'result');
  assert.strictEqual((await call('write_file', { path: '.gitignore', content: 'x' })).type, 'result');
});

test('the bridge cannot rewrite itself', async () => {
  await call('set_unrestricted', { enabled: true });
  for (const target of [path.join(srv, 'server.js'), path.join(srv, 'workspace.json'), path.join(root, 'app', 'extension', 'content.js')]) {
    assert.strictEqual((await call('write_file', { path: target, content: 'x' })).payload.code, 'PROTECTED_PATH', target);
  }
  await call('set_unrestricted', { enabled: false });
});

test('a file that is not UTF-8 is not edited', async () => {
  const bytes = Buffer.from('caf\xe9\nchange me\n', 'latin1');
  fs.writeFileSync(file('latin1.txt'), bytes);
  for (const [type, payload] of [
    ['edit_file', { path: 'latin1.txt', old_text: 'change me', new_text: 'done' }],
    ['apply_patch', { path: 'latin1.txt', edits: [{ old_text: 'change me', new_text: 'done' }] }]
  ]) assert.strictEqual((await call(type, payload)).payload.code, 'NOT_UTF8');
  assert.ok(fs.readFileSync(file('latin1.txt')).equals(bytes));
});

test('lines that look numbered can be edited in a Windows file', async () => {
  file('ports.txt', '80: http\r\n443: https\r\nhttp\r\nhttps\r\n');
  await call('edit_file', { path: 'ports.txt', old_text: '80: http\n443: https', new_text: 'x' });
  assert.strictEqual(fs.readFileSync(file('ports.txt'), 'utf-8'), 'x\r\nhttp\r\nhttps\r\n');
});

test('new text takes the line endings of the file', async () => {
  file('crlf.txt', 'a\r\nb\r\n');
  await call('edit_file', { path: 'crlf.txt', old_text: 'a', new_text: '1\n2' });
  assert.strictEqual(fs.readFileSync(file('crlf.txt'), 'utf-8'), '1\r\n2\r\nb\r\n');
});

test('one folder that cannot be opened does not fail the whole tree', async () => {
  fs.mkdirSync(path.join(ws, 'tree', 'locked'), { recursive: true });
  file('tree/ok.txt', 'x');
  const res = await call('list_tree', { path: 'tree' });
  assert.deepStrictEqual(res.payload.tree.map(e => e.name), ['locked', 'ok.txt']);
});

test('content search is plain text and skips huge files', async () => {
  fs.mkdirSync(path.join(ws, 'find'));
  file('find/a.txt', 'abc');
  file('find/huge.txt', 'a.c' + 'x'.repeat(11 * 1024 * 1024));
  const res = await call('search_files', { path: 'find', content_pattern: 'a.c' });
  assert.deepStrictEqual(res.payload.matches, []);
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

test('the bridge cannot be deleted through the folder above it', async () => {
  await call('set_unrestricted', { enabled: true });
  const res = await call('delete_file', { path: path.dirname(srv), recursive: true });
  await call('set_unrestricted', { enabled: false });
  assert.strictEqual(res.payload.code, 'PROTECTED_PATH');
  assert.ok(fs.existsSync(path.join(srv, 'server.js')));
});

test('replace_all never applies a stripped line number to parts of words', async () => {
  const before = 'http://a\nhttp://b\n';
  for (const old_text of ['3:', '80: http', '3:\n4:']) {
    file('n2.txt', before);
    const res = await call('edit_file', { path: 'n2.txt', old_text, new_text: 'Z', replace_all: true });
    assert.strictEqual(res.payload.code, 'NOT_FOUND', old_text);
    assert.strictEqual(fs.readFileSync(file('n2.txt'), 'utf-8'), before);
  }
  file('n3.txt', 'a\n  b\n'); // lines copied with their numbers still work
  await call('edit_file', { path: 'n3.txt', old_text: '2:   b', new_text: '  c' });
  assert.strictEqual(fs.readFileSync(file('n3.txt'), 'utf-8'), 'a\n  c\n');
});

test('search finds deep files, understands braces and says when it stops early', async () => {
  const deep = path.join(ws, 'deep', 'b', 'c', 'd', 'e', 'f', 'g');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'Main.java'), 'class Main {}');
  fs.writeFileSync(path.join(deep, 'x.tsx'), 'x');
  const found = await call('search_files', { path: 'deep', query: 'class Main' });
  assert.strictEqual(found.payload.matches.length, 1);
  assert.strictEqual(found.payload.truncated, false);
  for (const pattern of ['**/*.{ts,tsx}', '*.{ts,tsx}']) {
    assert.strictEqual((await call('find_files', { path: 'deep', pattern })).payload.matches.length, 1, pattern);
  }
  fs.mkdirSync(path.join(ws, 'many'));
  for (let i = 0; i < 205; i++) fs.writeFileSync(path.join(ws, 'many', `f${i}`), '');
  assert.strictEqual((await call('find_files', { path: 'many' })).payload.truncated, true);
});

test('a timeout below 1000 means seconds', async () => {
  file('slow.js', 'setTimeout(() => console.log("done"), 500)');
  const res = await call('run_command', { command: 'node slow.js', timeout: 60 });
  assert.strictEqual(res.payload.timed_out, undefined);
  assert.strictEqual(res.payload.stdout, 'done');
});

test('a character split between two output chunks survives', async () => {
  file('split.js', 'process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 300)');
  assert.strictEqual((await call('run_command', { command: 'node split.js' })).payload.stdout, 'é');
});

test('a program left running in the background does not hold the answer', async () => {
  const command = process.platform === 'win32' ? 'start /b ping -n 6 127.0.0.1' : 'sleep 5 &';
  const t0 = Date.now();
  const res = await call('run_command', { command });
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  assert.strictEqual(res.payload.exit_code, 0);
});

test('a program that cannot be started is reported, not fatal', async () => {
  const res = await call('open_app', { app: 'notepad' });
  assert.strictEqual(res.payload.code, 'SPAWN_FAILED');
  assert.strictEqual(proc.exitCode, null);
});

// Last: on the old code this stops the server
test('a strange request path does not stop the server', async () => {
  const net = require('net');
  for (const target of ['//', '//[', '/?token=%']) {
    await new Promise(res => {
      const s = net.connect(PORT, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
      s.on('data', () => s.end());
      s.on('error', res);
      s.on('close', res);
    });
    await sleep(300);
    assert.strictEqual(proc.exitCode, null, target);
  }
});
