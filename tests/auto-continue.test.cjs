const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const path = require('node:path');
const script = fs.readFileSync(path.join(__dirname, '../arena-auto-continue.user.js'), 'utf8');
const notice = 'The agent reached the tool-call limit for this turn. Send a message to continue where it left off.';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function create(html, setup = () => {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { url: 'https://arena.ai/agent/test', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  w.console.log = () => {};
  w.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, right: 110, bottom: 42, width: 100, height: 32 });
  const start = Date.now();
  w.Date.now = () => start + (Date.now() - start) * 30;
  const timeout = w.setTimeout.bind(w), interval = w.setInterval.bind(w);
  w.setTimeout = (fn, ms, ...args) => timeout(fn, ms / 30, ...args);
  w.setInterval = (fn, ms, ...args) => interval(fn, ms / 30, ...args);
  setup(w);
  w.eval(script);
  return dom;
}

const form = '<form><textarea></textarea><button type="submit" disabled>发送</button></form>';
function wireForm(w, onSend) {
  const t = w.document.querySelector('textarea'), b = w.document.querySelector('button');
  t.addEventListener('input', () => { b.disabled = !t.value; });
  b.addEventListener('click', (e) => { e.preventDefault(); onSend(t.value); });
}

test('持续显示或重新渲染的按钮只点击一次', async () => {
  let clicks = 0;
  const dom = create('<button>继续工作</button>', w => w.document.body.addEventListener('click', e => { if (e.target.textContent === '继续工作') clicks++; }));
  try {
    await pause(180);
    assert.equal(clicks, 1);
    dom.window.document.querySelector('button').replaceWith(dom.window.document.querySelector('button').cloneNode(true));
    await pause(160);
    assert.equal(clicks, 1);
  } finally { dom.window.close(); }
});

test('初始历史提示不发送，后续新提示只发送一次', async () => {
  const sent = [];
  const dom = create(`<p>${notice}</p>${form}`, w => wireForm(w, value => sent.push(value)));
  try {
    await pause(250);
    assert.deepEqual(sent, []);
    const p = dom.window.document.createElement('p'); p.textContent = notice; dom.window.document.body.prepend(p);
    await pause(330);
    assert.deepEqual(sent, ['继续']);
  } finally { dom.window.close(); }
});

test('输入框有草稿时不覆盖或发送', async () => {
  const sent = [];
  const dom = create(form, w => { wireForm(w, value => sent.push(value)); w.document.querySelector('textarea').value = '草稿'; });
  try {
    await pause(220);
    const p = dom.window.document.createElement('p'); p.textContent = notice; dom.window.document.body.prepend(p);
    await pause(300);
    assert.deepEqual(sent, []);
    assert.equal(dom.window.document.querySelector('textarea').value, '草稿');
  } finally { dom.window.close(); }
});

test('排队期间暂停和切换页面不会点击', async () => {
  let clicks = 0;
  const dom = create('<button>继续工作</button>', w => w.document.querySelector('button').onclick = () => clicks++);
  try {
    await pause(10);
    dom.window.__arenaAutoContinue.disable();
    dom.window.history.pushState({}, '', '/agent/other');
    await pause(160);
    assert.equal(clicks, 0);
  } finally { dom.window.close(); }
});

test('按钮消失足够久后可以处理下一次提示', async () => {
  let clicks = 0;
  const dom = create('<button>继续工作</button>', w => w.document.body.addEventListener('click', e => { if (e.target.textContent === '继续工作') clicks++; }));
  try {
    await pause(150);
    dom.window.document.querySelector('button').remove();
    await pause(430);
    const b = dom.window.document.createElement('button'); b.textContent = '继续工作'; dom.window.document.body.append(b);
    await pause(150);
    assert.equal(clicks, 2);
  } finally { dom.window.close(); }
});

test('刷新后仍显示的按钮不会再次点击', async () => {
  let clicks = 0;
  const key = 'arena_auto_continue_limit:/agent/test:button-locked';
  const dom = create('<button>继续工作</button>', w => {
    w.sessionStorage.setItem(key, '1');
    w.document.querySelector('button').onclick = () => clicks++;
  });
  try { await pause(180); assert.equal(clicks, 0); } finally { dom.window.close(); }
});

test('跨多个元素的英文提示可以识别并发送，重复按钮标签也可识别', async () => {
  const sent = [];
  const dom = create('<form><textarea></textarea><button type="button" aria-label="Send" title="Send" disabled>Send</button></form>', w => wireForm(w, value => sent.push(value)));
  try {
    await pause(220);
    const p = dom.window.document.createElement('p');
    p.innerHTML = 'The agent reached the <span>tool-call limit for this turn.</span> <span>Send a message to continue where it left off.</span>';
    dom.window.document.body.prepend(p);
    await pause(330);
    assert.deepEqual(sent, ['继续']);
  } finally { dom.window.close(); }
});

test('状态诊断不暴露草稿内容', async () => {
  const dom = create(form, w => { w.document.querySelector('textarea').value = '私密草稿'; });
  try {
    await pause(50);
    const status = dom.window.__arenaAutoContinue.status();
    assert.equal(status.editorFound, true);
    assert.equal(status.editorEmpty, false);
    assert.equal(JSON.stringify(status).includes('私密草稿'), false);
  } finally { dom.window.close(); }
});

test('油猴菜单能在隔离环境中显示无隐私内容的诊断', async () => {
  const commands = {};
  let result;
  const dom = create(form, w => {
    w.GM_registerMenuCommand = (name, fn) => { commands[name] = fn; };
    w.prompt = (message, value) => { result = JSON.parse(value); };
    w.document.querySelector('textarea').value = '秘密';
  });
  try {
    await pause(60);
    commands['🔎 查看识别状态']();
    assert.equal(result.version, '1.3.3');
    assert.equal(result.editorEmpty, false);
    assert.equal(JSON.stringify(result).includes('秘密'), false);
  } finally { dom.window.close(); }
});


test('输入后才出现发送按钮时仍能续发', async () => {
  const sent = [];
  const dom = create('<section><button aria-label="Attach">附件</button><div><textarea></textarea></div></section>', w => {
    const editor = w.document.querySelector('textarea');
    editor.addEventListener('input', () => {
      const button = w.document.createElement('button');
      button.type = 'button'; button.setAttribute('aria-label', 'Send message');
      button.setAttribute('data-perf-target', 'send');
      button.addEventListener('click', () => sent.push(editor.value));
      w.document.querySelector('section').append(button);
    });
  });
  try {
    await pause(220);
    const p = dom.window.document.createElement('p'); p.textContent = notice; dom.window.document.body.prepend(p);
    await pause(330);
    assert.deepEqual(sent, ['继续']);
  } finally { dom.window.close(); }
});

test('输入后没有可用发送按钮时保留文字且不误点', async () => {
  let clicks = 0;
  const dom = create('<section><textarea></textarea><button aria-label="Stop">停止</button></section>', w => {
    w.document.querySelector('button').addEventListener('click', () => clicks++);
  });
  try {
    await pause(220);
    const p = dom.window.document.createElement('p'); p.textContent = notice; dom.window.document.body.prepend(p);
    await pause(330);
    assert.equal(clicks, 0);
    assert.equal(dom.window.document.querySelector('textarea').value, '继续');
  } finally { dom.window.close(); }
});


test('同一页面仅尝试一次自动续发，即使出现更多提示', async () => {
  let sent = 0;
  const dom = create(form, w => {
    wireForm(w, () => { sent++; w.document.querySelector('textarea').value = ''; });
  });
  try {
    await pause(220);
    const addNotice = () => { const p = dom.window.document.createElement('p'); p.textContent = notice; dom.window.document.body.prepend(p); };
    addNotice(); await pause(330);
    assert.equal(sent, 1);
    addNotice(); await pause(330);
    assert.equal(sent, 1);
    assert.equal(dom.window.__arenaAutoContinue.status().limitAttempted, true);
  } finally { dom.window.close(); }
});

test('刷新后已尝试的页面不会再次自动输入', async () => {
  let sent = 0;
  const dom = create(form, w => {
    w.sessionStorage.setItem('arena_auto_continue_limit:/agent/test:attempted', '1');
    wireForm(w, () => sent++);
  });
  try {
    await pause(220);
    const p = dom.window.document.createElement('p'); p.textContent = notice; dom.window.document.body.prepend(p);
    await pause(330);
    assert.equal(sent, 0);
    assert.equal(dom.window.document.querySelector('textarea').value, '');
  } finally { dom.window.close(); }
});
