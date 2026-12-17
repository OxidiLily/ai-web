// Runs the real extension/background.js against a fake WebSocket. Run: node --test test/background.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf-8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function load() {
  const sockets = [], listeners = {}, sent = [], delays = [];
  class FakeSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor() { this.readyState = 0; sockets.push(this); }
    send(data) { sent.push(JSON.parse(data)); }
    close() { this.readyState = 2; }
  }
  const chrome = {
    storage: { local: { get: async () => ({}), set() {} }, onChanged: { addListener: fn => { listeners.storage = fn; } } },
    runtime: { id: 'x', onMessage: { addListener: fn => { listeners.message = fn; } } },
    tabs: { query: (_, cb) => cb([]), sendMessage: async () => {} }
  };
  const timers = [];
  vm.runInNewContext(SRC, {
    chrome, WebSocket: FakeSocket, console: { log() {}, warn() {}, error() {} }, clearTimeout, clearInterval,
    setTimeout: (f, ms) => { delays.push(ms); const t = setTimeout(f, ms); timers.push(t); return t; },
    setInterval: (f, ms) => { const t = setInterval(f, ms); timers.push(t); return t; }
  });
  const status = () => { let s; listeners.message({ type: 'wb_getStatus' }, {}, r => { s = r; }); return s; };
  return { sockets, listeners, status, sent, delays, stop: () => timers.forEach(clearTimeout) };
}

test('two connect requests at once open one socket', async () => {
  const bg = load();
  bg.listeners.message({ type: 'wb_reconnect' }, {}, () => {});
  await sleep(50);
  assert.strictEqual(bg.sockets.length, 1);
  bg.stop();
});

test('a late close of the old socket does not disconnect the new one', async () => {
  const bg = load();
  await sleep(50);
  const [old] = bg.sockets;
  old.readyState = 1; old.onopen();
  bg.listeners.storage({ serverUrl: { newValue: 'ws://127.0.0.1:9999' } });
  await sleep(50);
  const fresh = bg.sockets.at(-1);
  assert.notStrictEqual(fresh, old);
  fresh.readyState = 1; fresh.onopen();
  old.readyState = 3; old.onclose({ code: 1000, reason: '' });
  assert.strictEqual(bg.status().connected, true);
  bg.stop();
});

test('a command timeout in seconds is waited for in full', async () => {
  const bg = load();
  await sleep(50);
  const [sock] = bg.sockets;
  sock.readyState = 1; // OPEN
  bg.listeners.message({ type: 'wb_call', command: 'run_command', params: { timeout: 90 } }, {}, () => {});
  await sleep(50);
  assert.ok(bg.delays.includes(95000), bg.delays.join());
  bg.stop();
});
