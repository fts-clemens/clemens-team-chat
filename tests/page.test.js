'use strict';
// The page's own script and sw.js, run by Node alone: node tests/page.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const PAGE = read('index.html');
const SCRIPT = PAGE.match(/<script>([\s\S]*)<\/script>/)[1];
const IDS = Array.from(PAGE.matchAll(/ id="([\w-]+)"/g), (found) => found[1]);
const GREETING = PAGE.match(/<div class="msg assistant">([^<]*)/)[1];
const SIGNED_IN = { tc_token: 'made-up', tc_user: 'amy', tc_display: 'Amy' };
const settled = () => new Promise(setImmediate);

// ─── A small stand-in for the browser ───
// An element keeps what is put into it as text, and takes it in no other way
class Element {
  constructor(tag) {
    const classes = new Set();
    Object.assign(this, { tag, classes, inside: [], style: {}, className: '', value: '', scrollHeight: 0 });
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name) => classes.delete(name) || classes.add(name),
    };
  }
  get children() { return this.inside.filter((part) => part instanceof Element); }
  get textContent() { return this.inside.map((part) => part.textContent ?? part).join(''); }
  set textContent(text) { this.inside = text === '' ? [] : [String(text)]; }
  append(...parts) {
    for (const part of parts) {
      if (part instanceof Element) part.parent = this;
      this.inside.push(part instanceof Element ? part : String(part));
    }
  }
  appendChild(el) { this.append(el); return el; }
  remove() { this.parent.inside = this.parent.inside.filter((part) => part !== this); }
  focus() {}
}
for (const way of ['innerHTML', 'outerHTML', 'insertAdjacentHTML']) {
  const refuse = () => { throw new Error(`${way} is used`); };
  Object.defineProperty(Element.prototype, way, { get: refuse, set: refuse });
}

// Opens the page. `kept`: what the device has stored. `answers`: what the server says to a request,
// as [status, body] or a promise of it
function openPage(kept = {}, answers = {}) {
  const store = new Map(Object.entries(kept));
  const elements = new Map(IDS.map((id) => [id, new Element('div')]));
  const messages = elements.get('messages');
  messages.append(new Element('div'));
  messages.children[0].append(GREETING);
  const page = { store, messages, heard: {}, asked: [], loads: 0, get: (id) => elements.get(id) };
  page.run = vm.createContext({
    URL, window: { addEventListener: (name, f) => { page.heard[name] = f; } }, setTimeout: (f) => f(),
    navigator: { serviceWorker: { register: async (file) => { page.worker = file; } } },
    document: {
      createElement: (tag) => new Element(tag),
      getElementById: (id) => elements.get(id) ?? messages.children.find((el) => el.id === id) ?? null,
    },
    location: { reload: () => { page.loads += 1; } },
    localStorage: {
      getItem: (name) => store.get(name) ?? null,
      setItem: (name, value) => { store.set(name, String(value)); },
      removeItem: (name) => { store.delete(name); },
    },
    fetch: async (address, how = {}) => {
      const request = `${how.method ?? 'GET'} ${address.split('/team-chat')[1]}`;
      page.asked.push(request);
      const [status, body] = await (answers[request] ?? [404, {}]);
      return { ok: status < 400, status, json: async () => body };
    },
  });
  vm.runInContext(SCRIPT, page.run);
  return page;
}

// What a message shows: its text, and our own elements as (bold ..), (italic ..), (link ..), (time)
function shown(el) {
  return el.inside.map((part) => {
    if (!(part instanceof Element)) return part;
    if (part.className === 'link') {
      const [link, closing] = part.inside;
      assert.equal(link.tag, 'a');
      assert.equal(link.textContent, link.href);
      assert.equal(link.target, '_blank');
      assert.equal(link.rel, 'noopener noreferrer');
      return `(link ${link.href})${closing}`;
    }
    if (part.tag === 'span') {
      assert.equal(part.className, 'timestamp');
      assert.match(part.textContent, /\d/);
      return '(time)';
    }
    return `(${{ strong: 'bold', em: 'italic' }[part.tag]} ${shown(part)})`;
  }).join('');
}
const inWindow = (page) => page.messages.children.map(shown);

function ask(page, words) {
  page.get('msg-input').value = words;
  return page.run.sendMessage();
}

// ─── Messages ───
const AS_WRITTEN = 'Tom & "Ann": 5 < 7 > 3, it\'s <b>fine</b> &amp; good';
const NAME = 'one.example:1';  // In front of an "@" the browser takes this for a name and a password
const LONG = 'long'.repeat(75);
const MESSAGES = [
  ['text stays as it is written', AS_WRITTEN, AS_WRITTEN],
  ['line breaks stay', 'One\n  two\n\nthree', 'One\n  two\n\nthree'],
  ['bold and italic', 'It is **due** on the *first*.', 'It is (bold due) on the (italic first).'],
  ['text in bold stays text', '**5 < 7 <i>so</i>**', '(bold 5 < 7 <i>so</i>)'],
  ['a star in front of bold text stays', '* **Rent**: $5\n2 * 5 = **10**', '* (bold Rent): $5\n2 * 5 = (bold 10)'],
  ['bold and italic in each other', '***One*** **two *three*** ***four** five*',
    '(italic (bold One)) (bold two (italic three)) (italic (bold four) five)'],
  ['words with an address show both', 'See [Statement](https://there.example/s.pdf).',
    'See Statement: (link https://there.example/s.pdf).'],
  ['words with an address, in bold', '**[Statement](https://there.example/s.pdf)**',
    '(bold Statement: (link https://there.example/s.pdf))'],
  ['words that hold brackets', '[Rent [2026]](https://there.example/r)', 'Rent [2026]: (link https://there.example/r)'],
  ['brackets in front of a link stay text', '[1] [One](https://one.example/1) [2B] **due** https://two.example/2 [Three](https://one.example/3)',
    '[1] One: (link https://one.example/1) [2B] (bold due) (link https://two.example/2) Three: (link https://one.example/3)'],
  ['a link in the words of another one', '[a [One](https://one.example/1) b](https://two.example/2)',
    '[a One: (link https://one.example/1) b]( (link https://two.example/2))'],
  ['words that are an address', '[https://one.example](https://two.example/x)',
    'https://one.example: (link https://two.example/x)'],
  ['words of 300 signs, and of one more', `[${LONG}](https://there.example/x) [${LONG}g](https://there.example/x)`,
    `${LONG}: (link https://there.example/x) [${LONG}g]( (link https://there.example/x))`],
  ['text in the words stays text', '[<i>a</i> & "b"](https://there.example/x)',
    '<i>a</i> & "b": (link https://there.example/x)'],
  ['no words', '[](https://there.example/x)', '(link https://there.example/x)'],
  ['addresses alone', 'http://one.example/a https://two.example/b?c=1&d=2 or so',
    '(link http://one.example/a) (link https://two.example/b?c=1&d=2) or so'],
  ['a long address stays whole', `See https://there.example/${LONG}?x=1 now`, `See (link https://there.example/${LONG}?x=1) now`],
  ['a file name stays as the address has it', 'https://there.example/%3Ci%3Ea%20b.pdf',
    '(link https://there.example/%3Ci%3Ea%20b.pdf)'],
  ['the address of a stored file stays', 'https://made-up.supabase.co/storage/v1/object/sign/documents/a.pdf?token=1',
    '(link https://made-up.supabase.co/storage/v1/object/sign/documents/a.pdf?token=1)'],
  ['a quote mark ends an address', 'https://there.example/a"b', '(link https://there.example/a)"b'],
  ['a quote mark in the brackets', '[Statement](https://there.example/a"b)',
    'Statement: (link https://there.example/a%22b)'],
  ['a name in front of the host goes', `https://${NAME}@two.example/ [x](https://${NAME}@two.example/)`,
    '(link https://two.example/) x: (link https://two.example/)'],
  ['a letter of another alphabet', 'https://b\u0430nk.example/', '(link https://xn--bnk-6cd.example/)'],
  ['a thin blank ends an address', 'https://one.example\u2009.two.example/',
    '(link https://one.example/)\u2009.two.example/'],
  ['a sign without a width in the host', 'https://one.example\u200B.two.example/',
    '(link https://one.example.two.example/)'],
  ['a link left open takes no other one in', '[One](https://one.example/1[Two](https://two.example/2)',
    '[One]( (link https://one.example/1)Two: (link https://two.example/2)'],
  ['words left open take no other link in', '[One](x [Two](https://two.example/2)',
    '[One](x Two: (link https://two.example/2)'],
  ['links in a row stand apart', '[One](https://one.example/1)https://two.example/2[](https://one.example/3)',
    'One: (link https://one.example/1) (link https://two.example/2) (link https://one.example/3)'],
  ['a link in the middle of a word stands apart', 'one.example/go?to=https://two.example/2',
    'one.example/go?to= (link https://two.example/2)'],
  ['bold between a word and a link', 'one.example/**https://two.example/2** **one.example/**https://two.example/2',
    'one.example/(bold  (link https://two.example/2)) (bold one.example/) (link https://two.example/2)'],
  ['a sign without a width between two links', 'https://one.example/1\uFEFFhttps://two.example/2',
    '(link https://one.example/1)\uFEFF (link https://two.example/2)'],
  ['a bracket behind a link opens nothing', '[One](https://one.example/1)(https://two.example/2)',
    'One: (link https://one.example/1)( (link https://two.example/2))'],
  ['a line, an open bracket or quote before a link; a tab is no gap',
    'One:\n<(["\'\u201C\u2018https://two.example/2\thttps://two.example/3',
    'One:\n<(["\'\u201C\u2018(link https://two.example/2)\t (link https://two.example/3)'],
  ['what is no web address stays as written', '[Call](tel:100) [x]() [y](/z) ftp://one.example/ https://one.example:99999/',
    '[Call](tel:100) [x]() [y](/z) ftp://one.example/ https://one.example:99999/'],
  ['signs that turn the direction go',
    'a\u061Cb\u200Ec\u200Fd\u202Ae\u202Bf\u202Cg\u202Dh\u202Ei\u2066j\u2067k\u2068l\u2069m', 'abcdefghijklm'],
];
for (const [name, written, expected] of MESSAGES) {
  test(`message: ${name}`, () => {
    const el = openPage().run.addMessage('assistant', written);
    assert.equal(el.className, 'msg assistant');
    assert.equal(shown(el), `${expected}(time)`);
  });
}

// ─── A link's line ───
const lineOf = (message) => openPage().run.addMessage('assistant', message)
  .children.find((el) => el.className === 'link').inside;

// That box is cut at its beginning, so its last sign, the "/", is always seen
for (const [name, written, host, rest] of [
  ['with a port', 'https://there.example:8080/x?y=1', 'https://there.example:8080/', 'x?y=1'],
  ['of one word', 'http://intranet/x', 'http://intranet/', 'x'],
  ['with nothing behind it', 'https://there.example', 'https://there.example/', ''],
  ['with a question behind it', 'https://there.example?y=1', 'https://there.example/', '?y=1'],
]) {
  test(`a link has its host and the "/" behind it in a box of their own: a host ${name}`, () => {
    const [link] = lineOf(`[Statement](${written})`);
    assert.equal(link.children[0].tag, 'span');
    assert.deepEqual(link.inside.map((part) => part.textContent ?? part), [host, rest]);
  });
}

test('two signs that close the sentence stay on the line of the link', () => {
  for (const sign of '.,;:!?)]"\'') assert.equal(lineOf(`[x](https://there.example/)${sign}`)[1], sign);
  assert.equal(lineOf('("[x](https://there.example/).")')[1], '."');
  assert.equal(lineOf('[x](https://there.example/) (more)')[1], '');
  for (const [open, close] of ['()', '[]', '<>', '><', '""']) {
    assert.equal(lineOf(`${open}https://there.example/x${close}`)[0].href, 'https://there.example/x');
  }
});

// No test here can see a line. What these styles do was measured on a screen of 375 pixels
test('the styles that keep a link on one line and in its place', () => {
  const lines = PAGE.split(/\r?\n/);
  for (const rule of [
    '.msg .link { white-space: nowrap; }',
    ".msg .link::after { content: '\\200E'; }",
    '.msg .link a { position: relative; display: inline-block; max-width: 100%; padding-left: .5em; overflow: hidden; text-overflow: ellipsis; vertical-align: bottom; }',
    '.msg.user .link a { background: var(--primary); }',
    '.msg.assistant .link a { background: var(--surface2); }',
    '.msg .link a span { display: inline-flex; max-width: 100%; justify-content: flex-end; overflow: hidden; text-decoration: inherit; }',
  ]) assert.ok(lines.includes(rule), rule);
});

test('a long odd message takes a moment', () => {
  const { run } = openPage();
  const before = process.cpuUsage();
  for (const part of ['[', '[a]', '[](', '**http://one.example/**']) {
    run.addMessage('assistant', part.repeat(40000 / part.length));
  }
  const { user, system } = process.cpuUsage(before);
  assert.ok(user + system < 1e6, `${user + system} microseconds of this process's own work`);
});

test('the page puts in text only', () => {
  assert.doesNotMatch(PAGE, /innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser|srcdoc|document\.write/);
});

// ─── Opening ───
test('the page starts with one message, the greeting', () => {
  assert.equal(PAGE.match(/class="msg /g).length, 1);
});

test('the page starts its worker', () => {
  assert.equal(openPage().worker, 'sw.js');
});

const CONVERSATION = {
  messages: [{ role: 'user', content: 'Who is **late**?' }, { role: 'assistant', content: 'Nobody.' }],
};
const LIST = { conversations: [{ id: 'c1', title: '[leasing:amy] Who is late?' }, { id: 'c2' }] };

test('opening: the last conversation comes from the server', async () => {
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1', tc_conv_html: 'a copy of the older page' }, {
    'GET /conversations/c1': [200, CONVERSATION], 'GET /conversations': [200, LIST],
  });
  await settled();
  assert.deepEqual(inWindow(page), ['Who is (bold late)?', 'Nobody.']);
  assert.deepEqual(page.messages.children.map((el) => el.className), ['msg user', 'msg assistant']);
  assert.deepEqual([...page.store.keys()], [...Object.keys(SIGNED_IN), 'tc_conv_id']);
  const list = page.get('conv-list').children;
  assert.deepEqual(list.map((el) => [el.className, el.textContent]),
    [['conv-item active', 'Who is late?'], ['conv-item', 'Untitled']]);
  assert.equal(page.get('sidebar').classes.has('open'), false);
});

test('opening: a conversation that is gone leaves the greeting', async () => {
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c9' }, { 'GET /conversations': [200, LIST] });
  await settled();
  assert.deepEqual(inWindow(page), [GREETING]);
  assert.equal(page.get('conv-list').children.length, 2);
});

for (const [name, answer, line] of [
  ['answered', [200, { response: 'Yes.', conversation_id: 'c1' }], 'Yes.(time)'],
  ['that failed', [500, {}], 'Sorry, something went wrong. Please try again.(time)'],
]) {
  test(`opening: a question ${name} meanwhile stays`, async () => {
    let give;
    const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1' }, {
      'GET /conversations/c1': new Promise((resolve) => { give = resolve; }), 'POST /query': answer,
    });
    await ask(page, 'Is it paid?');
    give([200, CONVERSATION]);
    await settled();
    assert.deepEqual(inWindow(page), [GREETING, 'Is it paid?(time)', line]);
  });
}

test('opening: a chat begun meanwhile stays', async () => {
  let give;
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1' }, {
    'GET /conversations/c1': new Promise((resolve) => { give = resolve; }),
  });
  page.run.newChat();
  give([200, CONVERSATION]);
  await settled();
  assert.deepEqual(inWindow(page), ['New conversation started. How can I help you?(time)']);
  assert.deepEqual([...page.store.keys()], Object.keys(SIGNED_IN));
});

test('a conversation from the list opens and the list closes', async () => {
  const page = openPage(SIGNED_IN, {
    'GET /conversations': [200, LIST], 'GET /conversations/c1': [200, CONVERSATION],
  });
  await settled();
  page.run.toggleSidebar();
  page.get('conv-list').children[0].onclick();
  await settled();
  assert.deepEqual(inWindow(page), ['Who is (bold late)?', 'Nobody.']);
  assert.equal(page.store.get('tc_conv_id'), 'c1');
  assert.equal(page.get('sidebar').classes.has('open'), false);
});

// ─── Asking and leaving ───
test('an answer: its file gets a line, and the device keeps the id alone', async () => {
  const page = openPage(SIGNED_IN, {
    'POST /query': [200, {
      response: 'Here it is.', conversation_id: 'c3',
      tool_calls: [{ result: { export: { url: 'https://there.example/f.csv' } } }, {}],
    }],
  });
  const asking = ask(page, 'The list, please');
  const dots = page.messages.children.at(-1);
  assert.deepEqual([dots.className, dots.children.map((el) => el.tag)], ['typing', ['span', 'span', 'span']]);
  await asking;
  assert.deepEqual(inWindow(page), [GREETING, 'The list, please(time)', 'Here it is.(time)',
    '\u{1F4CE} File: (link https://there.example/f.csv)(time)']);
  assert.deepEqual(Object.fromEntries(page.store), { ...SIGNED_IN, tc_conv_id: 'c3' });
});

test('Logout empties the store and loads the page anew', async () => {
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1', tc_conv_html: 'x' }, {
    'GET /conversations': [200, LIST], 'POST /query': [200, { response: 'Yes.', conversation_id: 'c1' }],
  });
  await settled();
  const boxes = ['login-user', 'login-pin', 'msg-input'].map(page.get);
  for (const box of boxes) box.value = 'made up';
  const asking = page.run.sendMessage();
  boxes[2].value = 'made up';
  page.run.doLogout();
  assert.deepEqual([page.store.size, page.loads], [0, 1]);
  assert.deepEqual(['login-screen', 'chat-screen'].map((id) => page.get(id).style.display), ['none', 'none']);
  assert.deepEqual(boxes.map((box) => box.value), ['', '', '']);
  assert.deepEqual(['messages', 'conv-list', 'display-name'].map((id) => page.get(id).textContent), ['', '', '']);
  await asking;
  assert.equal(page.store.size, 0);
});

// `there`: what the other window does to the store that both share. This one hears of it at once (storage), or when the
// browser, which had kept it, shows it again (pageshow)
for (const [name, kept, there, empty] of [
  ['Logout', SIGNED_IN, (store) => store.clear(), true],
  ['Logout, heard of after the next sign-in', SIGNED_IN, (store) => store.set('tc_token', 'the next one'), true],
  ['another conversation', SIGNED_IN, (store) => store.set('tc_conv_id', 'c2'), false],
  ['a sign-in, with nobody signed in here', {}, (store) => store.set('tc_token', 'the next one'), false],
]) {
  test(`in another window: ${name}`, async () => {
    for (const event of ['storage', 'pageshow']) {
      const answers = { 'GET /conversations': [200, LIST] };
      const page = openPage(kept, answers);
      await settled();
      page.get('msg-input').value = 'made up';
      there(page.store);
      const stored = [...page.store];
      for (const kind of [event, 'storage']) {  // One Logout is heard of more than once
        page.heard[kind]();
        assert.equal(page.loads, empty ? 1 : 0, event);
      }
      if (empty) {  // An answer that comes in late lets the window ask once more. Without a key it is refused
        answers['GET /conversations'] = [401, {}];
        await page.run.loadConversations();
      }
      assert.deepEqual([page.loads, page.get('chat-screen').style.display === 'none'], empty ? [1, true] : [0, false], event);
      const left = ['messages', 'conv-list', 'display-name'].map((id) => page.get(id).textContent);
      assert.equal(left.join('') + page.get('msg-input').value === '', empty, event);
      assert.deepEqual([...page.store], stored, event);
      page.heard.pageshow();  // Somebody left the page before it had loaded anew, and comes back to it
      assert.equal(page.loads, empty ? 2 : 0, event);
    }
  });
}

test('an ended sign-in does the same once', async () => {
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1' }, {
    'GET /conversations': [401, {}], 'GET /conversations/c1': [401, {}],
  });
  await settled();
  assert.deepEqual([page.store.size, page.loads], [0, 1]);
  const anew = openPage({ tc_conv_id: 'c1', tc_conv_html: 'x' });
  await settled();
  assert.deepEqual([anew.asked, anew.loads, anew.store.size], [[], 0, 0]);
});

// ─── sw.js ───
// `stored`: the names of the stores that are there already
async function startWorker(stored) {
  const heard = {};
  const worker = { stores: new Map(stored.map((name) => [name, 'an older page'])), loaded: [], online: true };
  const url = 'https://chat.example/';
  vm.runInNewContext(read('sw.js'), {
    self: {
      addEventListener: (name, f) => { heard[name] = f; },
      skipWaiting: () => { worker.skipped = true; },
      clients: {
        claim: async () => { worker.claimed = true; },
        matchAll: async (which) => (worker.claimed && which.type === 'window' ? [
          { url },  // An older browser can't load a window from here
          { url, navigate: async () => { throw new Error('closed meanwhile'); } },
          { url, navigate: (to) => { worker.loaded.push(to); return new Promise(() => {}); } },
        ] : []),
      },
    },
    caches: {
      open: async (name) => ({ addAll: async (paths) => { worker.stores.set(name, `stored: ${paths}`); } }),
      keys: async () => [...worker.stores.keys()],
      delete: async (name) => worker.stores.delete(name),
      match: async () => worker.stores.values().next().value,
    },
    fetch: async () => { if (!worker.online) throw new Error('offline'); return 'from the network'; },
  });
  worker.fire = async (name, event) => {
    let answer = 'left to the browser';
    const take = (promise) => { answer = promise; };
    heard[name]?.({ ...event, [name === 'fetch' ? 'respondWith' : 'waitUntil']: take });
    return answer;
  };
  worker.get = (mode) => worker.fire('fetch', { request: { mode, url } });
  for (const event of ['install', 'activate']) assert.equal(await worker.fire(event), undefined);  // The browser waits for it
  await settled();
  return worker;
}

test('sw.js: an older store goes, and the open window loads once', { timeout: 5000 }, async () => {
  const worker = await startWorker(['clemens-chat-v2']);
  assert.deepEqual([...worker.stores], [['clemens-chat-v3', 'stored: /']]);
  assert.deepEqual(worker.loaded, ['https://chat.example/']);
  assert.equal(worker.skipped, true);
});

test('sw.js: a first visit loads nothing again', async () => {
  assert.deepEqual((await startWorker([])).loaded, []);
});

test('sw.js: the page comes from the network, without one the stored page', async () => {
  const worker = await startWorker([]);
  assert.equal(await worker.get('navigate'), 'from the network');
  worker.online = false;
  assert.equal(await worker.get('navigate'), 'stored: /');
});

test('sw.js: everything else is left to the browser', async () => {
  assert.equal(await (await startWorker([])).get('cors'), 'left to the browser');
});
