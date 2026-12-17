// Runs the real extension/content.js against a fake claude.ai page. Run: node --test test/content.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf-8');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toolText = (command, params) => `###WB_TOOL###\n${JSON.stringify({ command, params })}\n###END_WB_TOOL###`;

async function page({ approve = true, delay = 3000, unrestricted = false, pageText = '', sendFails = false, result = {}, connected = true } = {}, script) {
  const state = { msgs: [], generating: false, href: 'https://claude.ai/new', confirms: [], answers: [], sends: 0, pasted: [] };
  const calls = [];
  const created = [];
  const docListeners = {};
  const el = (text = '') => {
    const e = {
      textContent: text, innerHTML: '', innerText: '', dataset: {}, hidden: false, listeners: {},
      style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} },
      querySelector: s => (s.startsWith('.standard') ? null : s === '#wb-stop-btn' ? stopButton : el()), querySelectorAll: () => [],
      closest: () => null, getClientRects: () => [1], setAttribute() {}, getAttribute: () => null,
      removeAttribute() {}, after() {}, remove() {}, appendChild() {}, focus() {}, contains: () => false,
      addEventListener(type, fn) { e.listeners[type] = fn; }, dispatchEvent: () => true
    };
    e.parentElement = null;
    return e;
  };
  const input = el();
  input.isContentEditable = true;
  // The agent's own paste lands in the box; other pastes are ignored so the innerHTML fallback stays testable
  input.dispatchEvent = e => { if (e.text?.includes('⚙WB⚙')) input.textContent = e.text; return true; };
  const sendButton = el();
  const stopButton = el();
  sendButton.click = () => {
    state.sends++;
    if (sendFails) return;
    input.textContent = '';
    const next = state.answers.shift();
    if (next) setTimeout(() => { state.msgs = [...state.msgs, el(next)]; }, 200);
  };
  const document = {
    body: Object.assign(el(), { innerText: pageText }), documentElement: el(), readyState: 'complete',
    querySelector: s => {
      if (s.startsWith('div.ProseMirror')) return input;
      if (s === 'button[aria-label="Send Message"]') return sendButton;
      return state.generating && s === '[data-is-streaming="true"]' ? el() : null;
    },
    querySelectorAll: s => (s.startsWith('[data-testid="assistant-message"]') ? state.msgs : []),
    getElementById: () => null,
    createElement: () => { const e = el(); created.push(e); return e; },
    addEventListener: (type, fn) => { docListeners[type] = fn; },
    createTreeWalker: () => ({ nextNode: () => null }),
    execCommand: () => true
  };
  const location = { hostname: 'claude.ai', get href() { return state.href; } };
  const chrome = { runtime: { id: 'x', onMessage: { addListener() {} }, sendMessage(m, cb) {
    if (m.type === 'wb_getStatus') return cb({ connected, workspace: 'C:/ws', unrestricted });
    calls.push(m.command);
    setTimeout(() => cb({ success: true, result }), delay);
  } } };
  // Every timer the page starts is tracked: unfinished waits would keep node alive for minutes.
  const timers = new Set();
  let done = false;
  const track = start => (f, ms) => { if (done) return 0; const t = start(f, ms); timers.add(t); return t; };
  const Ev = class {};
  const ctx = vm.createContext({
    window: { location, getComputedStyle: () => ({ backgroundColor: '' }), confirm: msg => { state.confirms.push(msg); return approve; } },
    getComputedStyle: () => ({ visibility: 'visible' }), document, location, chrome, console: { log() {} },
    setTimeout: track(setTimeout), clearTimeout, clearInterval, AbortController, NodeFilter: {},
    DataTransfer: class { setData(_, text) { state.pasted.push(text); this.text = text; } }, ClipboardEvent: class { constructor(_, o) { this.text = o?.clipboardData?.text; } }, InputEvent: Ev, Event: Ev, KeyboardEvent: Ev, MouseEvent: Ev,
    setInterval: track(setInterval),
    requestAnimationFrame: () => {}
  });
  vm.runInContext(SRC, ctx);
  await sleep(100);

  const ui = {
    state, calls, input, created,
    clickStop: () => stopButton.listeners.click({ stopPropagation() {}, preventDefault() {} }),
    clickFab: () => created.find(e => e.id === 'wb-fab').listeners.click(),
    // a real site empties the box once it has sent the message
    userSends: (text, extra) => { input.textContent = text; docListeners.keydown({ key: 'Enter', target: input, isTrusted: true, ...extra }); input.textContent = ''; },
    aiReplies: text => { state.msgs = [...state.msgs, el(text)]; }
  };
  try { await script(ui); } finally { done = true; timers.forEach(clearTimeout); }
  return ui;
}

// Turn WebBridge on, send a prompt, let the AI answer with one tool call.
const ask = (command, params = {}) => async ui => {
  ui.clickFab();
  ui.userSends('tolong');
  await sleep(100);
  ui.aiReplies(toolText(command, params));
  await sleep(1200);
};

test('a normal request runs the tool once, without asking', async () => {
  const ui = await page({}, ask('read_file', { path: 'a' }));
  assert.deepStrictEqual(ui.calls, ['read_file']);
  assert.strictEqual(ui.state.confirms.length, 0);
});

for (const command of ['set_unrestricted', 'set_workspace', 'cancel_running', 'bogus']) {
  test(`the AI cannot call ${command}`, async () => {
    const ui = await page({}, ask(command));
    assert.ok(!ui.calls.includes(command));
  });
}

for (const command of ['run_command', 'open_app', 'close_app', 'delete_file', 'rm', 'rmdir', 'delete_directory']) {
  test(`${command} is not run when the user refuses`, async () => {
    const ui = await page({ approve: false }, ask(command, { command: 'echo hi' }));
    assert.strictEqual(ui.state.confirms.length, 1);
    assert.deepStrictEqual(ui.calls, []);
  });
}

test('run_command runs after approval and the dialog shows the command', async () => {
  const ui = await page({}, ask('run_command', { command: 'echo hi' }));
  assert.match(ui.state.confirms[0], /echo hi/);
  assert.deepStrictEqual(ui.calls, ['run_command']);
});

test('a command too long to review is refused without a dialog', async () => {
  const ui = await page({}, ask('run_command', { command: 'echo ' + 'x'.repeat(2000) }));
  assert.strictEqual(ui.state.confirms.length, 0);
  assert.deepStrictEqual(ui.calls, []);
});

test('nothing is injected or run until the button is clicked', async () => {
  const ui = await page({}, async ui => {
    ui.userSends('resep nasi goreng');
    await sleep(100);
    ui.aiReplies(toolText('read_file', { path: 'a' }));
    await sleep(1000);
  });
  assert.strictEqual(ui.input.innerHTML, '');
  assert.deepStrictEqual(ui.calls, []);
});

test('a tool call in an old chat that renders after page load is not run', async () => {
  const ui = await page({}, async ui => {
    await sleep(400);
    ui.aiReplies(toolText('read_file', { path: 'a' }));
    await sleep(1000);
  });
  assert.deepStrictEqual(ui.calls, []);
});

test('switching to another chat while waiting does not run its tool call', async () => {
  const ui = await page({}, async ui => {
    ui.state.href = 'https://claude.ai/chat/1';
    ui.state.msgs = [];
    ui.aiReplies('halo');
    await sleep(900);
    ui.clickFab();
    ui.userSends('tolong');
    ui.state.generating = true;
    await sleep(500);
    ui.state.href = 'https://claude.ai/chat/2';
    ui.state.msgs = [];
    ui.aiReplies('satu');
    ui.aiReplies(toolText('read_file', { path: 'old' }));
    ui.state.generating = false;
    await sleep(1500);
  });
  assert.deepStrictEqual(ui.calls, []);
});

test('a new chat getting its URL mid-answer runs the tool exactly once', async () => {
  const ui = await page({}, async ui => {
    ui.clickFab();
    ui.userSends('tolong');
    ui.state.generating = true;
    await sleep(300);
    ui.aiReplies(toolText('read_file', { path: 'a' }));
    await sleep(600);
    ui.state.href = 'https://claude.ai/chat/123';
    await sleep(1200);
    ui.state.generating = false;
    await sleep(1500);
  });
  assert.deepStrictEqual(ui.calls, ['read_file']);
});

test('clicking the button again turns WebBridge off', async () => {
  const ui = await page({}, async ui => {
    ui.clickFab();
    ui.clickFab();
    ui.userSends('tolong');
    await sleep(100);
    ui.aiReplies(toolText('read_file', { path: 'a' }));
    await sleep(1000);
  });
  assert.deepStrictEqual(ui.calls, []);
});

const until = async cond => { for (let i = 0; i < 300 && !cond(); i++) await sleep(50); };
const lastIs = (ui, text) => () => ui.state.msgs.at(-1)?.textContent === text;

test('the agent loop keeps running tools, also after a second message', async () => {
  const ui = await page({ delay: 50 }, async ui => {
    ui.state.answers = [toolText('list_tree', {}), 'selesai']; // replies to the tool results
    await ask('read_file', { path: 'a' })(ui);
    await until(lastIs(ui, 'selesai'));
    await sleep(2500);
    ui.userSends('lanjut');
    await sleep(100);
    ui.aiReplies(toolText('get_file_info', { path: 'a' }));
    await sleep(1500);
  });
  assert.deepStrictEqual(ui.calls, ['read_file', 'list_tree', 'get_file_info']);
});

test('a message sent while the agent is still wrapping up is not forgotten', async () => {
  const ui = await page({ delay: 50 }, async ui => {
    ui.state.answers = ['selesai'];
    await ask('read_file', { path: 'a' })(ui);
    await until(lastIs(ui, 'selesai'));
    await sleep(300);
    ui.userSends('lanjut');
    await sleep(3500);
    ui.aiReplies(toolText('list_tree', {}));
    await sleep(1500);
  });
  assert.deepStrictEqual(ui.calls, ['read_file', 'list_tree']);
});

test('with Global Access on, writing asks first and shows where, not the whole content', async () => {
  const params = { path: 'C:/x/run.bat', content: 'x'.repeat(5000) };
  const refused = await page({ unrestricted: true, approve: false }, ask('write_file', params));
  assert.deepStrictEqual(refused.calls, []);
  const approved = await page({ unrestricted: true }, ask('write_file', params));
  assert.deepStrictEqual(approved.calls, ['write_file']);
  assert.match(approved.state.confirms[0], /run\.bat/);
  assert.ok(approved.state.confirms[0].length < 500);
});

test('inside the workspace, writing does not ask', async () => {
  const ui = await page({}, ask('write_file', { path: 'a', content: 'b' }));
  assert.deepStrictEqual(ui.calls, ['write_file']);
  assert.strictEqual(ui.state.confirms.length, 0);
});

test('"rate limit" somewhere on the page does not stall the agent', async () => {
  const ui = await page({ delay: 50, pageText: 'notes about rate limit' }, async ui => {
    ui.state.answers = [toolText('list_tree', {})];
    await ask('read_file', { path: 'a' })(ui);
    await sleep(3000);
  });
  assert.deepStrictEqual(ui.calls, ['read_file', 'list_tree']);
});

test('Enter that only confirms an input method composition injects nothing', async () => {
  const ui = await page({}, async ui => { ui.clickFab(); ui.userSends('ni', { isComposing: true }); });
  assert.strictEqual(ui.input.innerHTML, '');
});

// The parser on its own
const parse = new Function(SRC.slice(SRC.indexOf('function sanitizeJsonString'), SRC.indexOf('// ── Core loop ──')) + '; return parse;')();
const block = json => `###WB_TOOL###\n${json}\n###END_WB_TOOL###`;

test('a cut-off reply never becomes a write', () => {
  for (const text of [
    '###WB_TOOL###\n{"command":"write_file","params":{"path":"a.js","content":"function f() { return 1; }\\nfunction g() {',
    block('{"command":"write_file","params":{"path":"a.js","content":"half}}')
  ]) assert.strictEqual(parse(text).command, 'invalid_json');
});

test('mentioning the marker in prose is not a tool call', () => {
  assert.strictEqual(parse('Saya akan memakai sintaks ###WB_TOOL### nanti.'), null);
});

test('quotes, apostrophes, special spaces and trailing commas in content stay as written', () => {
  for (const content of ['He said “hi”', 'it’s\u00a0here', 'const a = [1,]; const b = {x: 1,}']) {
    assert.strictEqual(parse(block(JSON.stringify({ command: 'write_file', params: { path: 'a', content } }))).params.content, content);
  }
  // raw newlines inside the string: repaired, but the commas in the content are kept
  assert.strictEqual(parse(block('{"command":"write_file","params":{"path":"a","content":"[1,\n]"}}')).params.content, '[1,\n]');
});

test('common JSON mistakes are still repaired', () => {
  assert.strictEqual(parse(block('{"command":"read_file","params":{"path":"E:\\tes\\rtx.md",},}')).params.path, 'E:\\tes\\rtx.md');
  assert.strictEqual(parse(block('{“command”: “list_tree”, “params”: {}}')).command, 'list_tree');
});

test('HTML in the user message stays text in the fallback that uses innerHTML', async () => {
  const ui = await page({}, async ui => { ui.clickFab(); ui.userSends('<img src=x onerror=alert(1)>'); });
  assert.match(ui.input.innerHTML, /&lt;img/);
  assert.doesNotMatch(ui.input.innerHTML, /<img/);
});

test('a file that mentions the tool markers can still be written', () => {
  const content = 'Syntax: ###WB_TOOL### {x}\n###WB_TOOL###\n{"command":"delete_file"}\n###END_WB_TOOL###';
  const call = parse(block(JSON.stringify({ command: 'write_file', params: { path: 'README.md', content } })));
  assert.strictEqual(call.command, 'write_file');
  assert.strictEqual(call.params.content, content);
});

test('a block quoted inside an explanation is not run', () => {
  const quoted = block('{"command":"write_file","params":{"path":"x","content":"y"}}');
  assert.strictEqual(parse(`Isi file itu:\n${quoted}\nJangan dijalankan.`), null);
  // what a code block leaves around the text is not an explanation
  for (const tail of ['\n```', '\n````\nCopy', 'CopyDownload', '\n复制']) assert.strictEqual(parse(quoted + tail).command, 'write_file', tail);
});

test('a huge tool result is cut before it is typed into the chat', async () => {
  const ui = await page({ delay: 50, result: { raw: 'x'.repeat(300000) } }, ask('read_file', { path: 'a' }));
  await sleep(100);
  const sent = ui.state.pasted.at(-1);
  assert.ok(sent.length < 60000, String(sent.length));
  assert.match(sent, /TRUNCATED/);
});

test('a failed send says so instead of waiting for a rate limit', async () => {
  const ui = await page({ delay: 50, sendFails: true }, async ui => {
    await ask('read_file', { path: 'a' })(ui);
    await sleep(6000);
  });
  assert.ok(ui.created.some(e => /Gagal mengirim/.test(e.textContent)));
  assert.ok(!ui.created.some(e => /Rate limit/.test(e.textContent)));
});

test('Stop kills the running command and sends nothing more', async () => {
  const ui = await page({}, async ui => {
    await ask('run_command', { command: 'ping' })(ui);
    ui.clickStop();
    await sleep(3500);
  });
  assert.deepStrictEqual(ui.calls, ['run_command', 'cancel_running']);
  assert.strictEqual(ui.state.sends, 0);
});

test('switching chat stops the running command', async () => {
  const ui = await page({}, async ui => {
    ui.state.answers = [];
    await ask('run_command', { command: 'ping' })(ui);
    ui.state.href = 'https://claude.ai/chat/other'; // first change belongs to the new chat
    await sleep(900);
    ui.state.href = 'https://claude.ai/chat/elsewhere'; // a second change must not cancel twice
    await sleep(900);
  });
  assert.deepStrictEqual(ui.calls, ['run_command', 'cancel_running']);
});

test('the same tool call twice in a row runs twice', async () => {
  const ui = await page({ delay: 50 }, async ui => {
    ui.state.answers = [toolText('read_file', { path: 'a' })];
    await ask('read_file', { path: 'a' })(ui);
    await until(() => ui.calls.length === 2);
  });
  assert.deepStrictEqual(ui.calls, ['read_file', 'read_file']);
});

test('writing a file that other tools run on their own asks first', async () => {
  for (const [command, params] of [
    ['write_file', { path: 'package.json', content: '{}' }],
    ['create_file', { path: '.husky/pre-commit', content: 'x' }],
    ['edit_file', { path: 'app\\.vscode\\tasks.json', old_text: 'a', new_text: 'b' }],
    ['move_file', { source: 'a', destination: 'sub/Package.json' }]
  ]) {
    const ui = await page({ approve: false }, ask(command, params));
    assert.strictEqual(ui.state.confirms.length, 1, command);
    assert.deepStrictEqual(ui.calls, [], command);
  }
  const plain = await page({}, ask('write_file', { path: 'docs/package.json.md', content: 'x' }));
  assert.strictEqual(plain.state.confirms.length, 0);
});

test('the button does not claim to be on while the bridge is away', async () => {
  const ui = await page({ connected: false }, async ui => { ui.clickFab(); });
  assert.ok(!ui.created.some(e => /aktif di chat/.test(e.textContent)));
  assert.ok(ui.created.some(e => /belum tersambung/i.test(e.textContent)));
});

test('a draft in the box is left alone, and the result follows once it is gone', async () => {
  const ui = await page({ delay: 2000 }, async ui => {
    await ask('read_file', { path: 'a' })(ui);
    ui.input.textContent = 'draf saya';
    await sleep(3000);
    assert.strictEqual(ui.state.sends, 0);
    assert.strictEqual(ui.input.textContent, 'draf saya');
    ui.input.textContent = '';
    await until(() => ui.state.sends === 1);
  });
  assert.strictEqual(ui.state.sends, 1);
});

test('when the user sends the draft, the held result is dropped', async () => {
  const ui = await page({ delay: 2000 }, async ui => {
    await ask('read_file', { path: 'a' })(ui);
    ui.input.textContent = 'draf saya';
    await sleep(3000);
    ui.userSends('draf saya');
    await sleep(2000);
  });
  assert.strictEqual(ui.state.sends, 0);
});

test('a cut-off search result says so', async () => {
  const ui = await page({ delay: 50, result: { matches: [{ path: 'a' }], truncated: true } }, ask('search_files', {}));
  await sleep(300);
  assert.match(ui.state.pasted.at(-1), /more results/i);
});
