'use strict';
// The page's own script and sw.js, run by Node alone: node tests/page.test.js
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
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
// as [status, body] or a promise of it. Then what is special about the browser. `older`: its windows can't send each other
// messages. `words`: it puts them into the box for a question while it reads the page. `styles`: it knows these.
// `page.now` is the time there
function openPage(kept = {}, answers = {}, { older = false, words = '', styles = [] } = {}) {
  const store = new Map(Object.entries(kept));
  const elements = new Map(IDS.map((id) => [id, new Element('div')]));
  elements.get('question-box').value = words;
  const messages = elements.get('messages');
  messages.append(new Element('div'));
  messages.children[0].append(GREETING);
  const page = { store, messages, heard: {}, asked: [], loads: 0, told: [], now: 1000, get: (id) => elements.get(id) };
  const window = { addEventListener: (name, f) => { page.heard[name] = f; } };
  if (!older) {
    window.BroadcastChannel = class {
      constructor() { page.others = this; }
      postMessage(what) { page.told.push(what); }
    };
  }
  page.run = vm.createContext({
    URL, window, setTimeout: (f) => f(), Date: class extends Date { static now() { return page.now; } },
    CSS: { supports: (name) => styles.includes(name) },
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
  page.get('question-box').value = words;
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

// A name that nothing in the page has makes a style do nothing, and stops the script
test('the styles and the script name only what is in the page', () => {
  const styles = PAGE.match(/<style>([\s\S]*)<\/style>/)[1];
  const rules = Array.from(styles.matchAll(/^([^{}\n]*)\{/gm), (found) => found[1]).join('\n');
  const names = [...rules.matchAll(/#([\w-]+)/g), ...SCRIPT.matchAll(/getElementById\('([\w-]+)'\)/g)].map((found) => found[1]);
  assert.deepEqual(names.filter((name) => !IDS.includes(name)), ['typing-indicator']);  // The script puts this one in itself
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
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1 amy', tc_conv_html: 'a copy of the older page' }, {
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
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c9 amy' }, { 'GET /conversations': [200, LIST] });
  await settled();
  assert.deepEqual(inWindow(page), [GREETING]);
  assert.equal(page.get('conv-list').children.length, 2);
});

for (const [name, user, stored, comes] of [
  ['of somebody whose name is two words', 'amy lee', 'c1 amy lee', true],
  ['of somebody else', 'amy', 'c1 ben', false],
  ['of somebody whose name ends alike', 'lee', 'c1 amy lee', false],
  ['that an older page stored without a name', 'amy', 'c1', false],
]) {
  test(`opening: a conversation ${name} ${comes ? 'comes' : 'stays closed'}`, async () => {
    const page = openPage({ ...SIGNED_IN, tc_user: user, tc_conv_id: stored }, { 'GET /conversations/c1': [200, CONVERSATION] });
    await settled();
    assert.equal(page.asked.some((request) => request.startsWith('GET /conversations/')), comes);
    assert.deepEqual(inWindow(page), comes ? ['Who is (bold late)?', 'Nobody.'] : [GREETING]);
  });
}

for (const [name, answer, line] of [
  ['answered', [200, { response: 'Yes.', conversation_id: 'c1' }], 'Yes.(time)'],
  ['that failed', [500, {}], 'Sorry, something went wrong. Please try again.(time)'],
]) {
  test(`opening: a question ${name} meanwhile stays`, async () => {
    let give;
    const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1 amy' }, {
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
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1 amy' }, {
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
  assert.equal(page.store.get('tc_conv_id'), 'c1 amy');
  assert.equal(page.get('sidebar').classes.has('open'), false);
});

// ─── Signing in ───
// Presses Sign In. What comes back gives the answer to this press: its status (0: no connection), then, once `between`
// has happened, what it says
function press(page, answers, name) {
  page.get('login-user').value = name;
  page.get('login-pin').value = '0000';
  let give, fail;
  answers['POST /auth/login'] = new Promise((resolve, reject) => { [give, fail] = [resolve, reject]; });
  page.run.doLogin();
  return async (status = 200, between = () => {}) => {
    let say;
    if (status) give([status, new Promise((resolve) => { say = resolve; })]);
    else fail(new Error('offline'));
    await settled();
    between();
    say?.(status === 200 ? { token: `key of ${name}`, username: name, display_name: name } : { detail: 'Wrong PIN' });
    await settled();
  };
}
const signIn = (page) => [page.store.get('tc_token'), page.get('chat-screen').style.display, page.get('login-error').textContent];

test('Sign In: an answer opens the chat, a refusal says why', async () => {
  for (const [status, seen] of [[200, ['key of amy', 'flex', '']], [401, [undefined, undefined, 'Wrong PIN']],
    [0, [undefined, undefined, 'Connection error. Try again.']]]) {
    const answers = {};
    const page = openPage({}, answers);
    await press(page, answers, 'amy')(status);
    assert.deepEqual(signIn(page), seen);
  }
});

// The other window's sign-in can come before this press or behind it
test('Sign In: a refusal changes nothing for whoever has signed in meanwhile in another window', async () => {
  for (const [status, before] of [[401, true], [401, false], [0, true], [0, false]]) {
    const answers = {};
    const page = openPage({}, answers);
    const there = () => Object.entries(SIGNED_IN).forEach(([name, value]) => page.store.set(name, value));
    if (before) there();
    const answer = press(page, answers, 'ben');
    if (!before) there();
    await answer(status);
    assert.deepEqual(Object.fromEntries(page.store), SIGNED_IN, `${status}, ${before}`);
  }
});

test('Sign In: capitals and blanks make no other name', async () => {
  for (const [name, then] of [['amy', 'Amy'], ['Amy', 'amy'], ['amy', ' amy ']]) {
    const answers = {};
    const page = openPage({}, answers);
    await press(page, answers, name)(200, () => { page.get('login-user').value = then; });
    assert.deepEqual(signIn(page), [`key of ${name}`, 'flex', ''], `${name}, then "${then}"`);
  }
});

test('Sign In: when the browser refuses to keep something nobody is in, nor after the next load, and the next press counts', async () => {
  for (const [refused, older] of ['tc_user', 'tc_display', 'tc_token'].flatMap((name) => [[name, {}], [name, SIGNED_IN]])) {
    const answers = {};
    const page = openPage({}, answers);
    for (const [name, value] of Object.entries(older)) page.store.set(name, value);  // Another window did, meanwhile
    const keep = page.store.set;
    page.store.set = (name, value) => {
      if (name === refused) throw new Error('no room');
      return keep.call(page.store, name, value);
    };
    await press(page, answers, 'amy')();
    assert.deepEqual(signIn(page), [undefined, undefined, 'Connection error. Try again.'], refused);
    assert.equal(openPage(Object.fromEntries(page.store)).get('chat-screen').style.display, undefined, refused);
    page.store.set = keep;
    await press(page, answers, 'amy')();
    assert.deepEqual(signIn(page).slice(0, 2), ['key of amy', 'flex'], refused);
  }
});

test('Sign In: a key that was kept without a name lets nobody in, and the next press counts', async () => {
  const answers = {};
  const page = openPage({ tc_token: 'made-up' }, answers);
  assert.deepEqual(signIn(page), ['made-up', undefined, '']);
  await press(page, answers, 'amy')();
  assert.deepEqual(signIn(page), ['key of amy', 'flex', '']);
});

test('Sign In pressed by two people: only the newest name counts, whichever is answered first', async () => {
  for (const older of [200, 401, 0]) {
    const answers = {};
    let page = openPage({}, answers);
    let presses = ['amy', 'ben'].map((name) => press(page, answers, name));
    await presses[0](older);
    assert.deepEqual(signIn(page), [undefined, undefined, ''], `${older}`);
    await presses[1]();
    assert.deepEqual(signIn(page), ['key of ben', 'flex', ''], `${older}`);
    page = openPage({}, answers);
    presses = ['amy', 'ben'].map((name) => press(page, answers, name));
    await presses[1]();
    await presses[0](older);
    assert.deepEqual(signIn(page), ['key of ben', 'flex', ''], `${older}`);
  }
});

// Two presses at one moment can get two different answers
test('Sign In pressed twice by one person: the first answer that lets them in counts', async () => {
  for (const order of [[[1, 401], [0, 200]], [[0, 200], [1, 401]], [[0, 401], [1, 200]], [[1, 0], [0, 200]], [[1, 200], [0, 200]]]) {
    const answers = {};
    const page = openPage({}, answers);
    const presses = ['amy', 'amy'].map((name) => press(page, answers, name));
    for (const [which, status] of order) await presses[which](status);
    assert.deepEqual(signIn(page).slice(0, 2), ['key of amy', 'flex'], `${order}`);
    assert.deepEqual(page.asked.filter((request) => request.startsWith('GET')), ['GET /conversations'], `${order}`);
  }
});

test('Sign In: no press counts after a Logout, here or in another window', async () => {
  const answers = {};
  let page = openPage({}, answers);
  const presses = ['amy', 'ben'].map((name) => press(page, answers, name));
  await presses[1]();
  await presses[0](200, page.run.doLogout);
  assert.deepEqual([page.store.size, page.loads, ...signIn(page)], [0, 1, undefined, 'none', '']);
  page = openPage({}, answers);
  await press(page, answers, 'amy')(200, () => {
    page.others.onmessage({ data: page.now });
    assert.deepEqual(['login-user', 'login-pin'].map((id) => page.get(id).value), ['', '']);
    page.get('login-user').value = 'amy';  // Somebody types the same name again
  });
  assert.deepEqual([page.store.size, page.loads, ...signIn(page)], [0, 0, undefined, undefined, '']);
});

// A window that was asleep takes an answer first and hears then of what happened before it
test('Sign In: an answer that came in after a Logout counts no more once the window hears of that', async () => {
  for (const [loggedOut, key, stays] of [[1500, 'key of amy', false], [500, 'key of amy', true], [2500, 'key of amy', true],
    [1500, 'the next one', true]]) {
    const answers = {};
    const page = openPage({}, answers);
    const answer = press(page, answers, 'amy');  // At 1000
    page.now = 2000;
    await answer();
    page.store.set('tc_token', key);
    page.others.onmessage({ data: loggedOut });
    const seen = [page.store.size, page.loads, page.get('chat-screen').style.display, page.get('login-user').value, page.told];
    assert.deepEqual(seen, stays ? [3, 0, 'flex', 'amy', []] : [0, 1, 'none', '', []], `${loggedOut}, ${key}`);
  }
});

test('Sign In: the box for a question starts empty', async () => {
  const answers = {};
  const page = openPage({}, answers);
  page.get('question-box').value = 'made up';
  await press(page, answers, 'ben')();
  assert.equal(page.get('question-box').value, '');
});

// On the way back to a page some browsers fill the box while they still read the page
test('opening: the box for a question starts empty too, with somebody signed in or nobody', () => {
  for (const kept of [{ tc_token: 'made-up', tc_user: 'ben', tc_display: 'Ben' }, {}]) {
    assert.equal(openPage(kept, {}, { words: 'made up' }).get('question-box').value, '', kept.tc_user);
  }
});

// The others put half-written words back only into a box with the same name. No test here can see them do so
test('the box for a question has the name of whoever is signed in', async () => {
  assert.doesNotMatch(PAGE, /<textarea[^>]* name=/);
  assert.equal(openPage(SIGNED_IN).get('question-box').name, 'amy');
  const answers = {};
  const page = openPage({}, answers);
  assert.equal(page.get('question-box').name, undefined);
  await press(page, answers, 'ben')();
  assert.equal(page.get('question-box').name, 'ben');
});

// Firefox keeps nothing of a box with "off", also not for a closed tab. No test here can see that either
test('the box for a question has "off" in Firefox alone', () => {
  assert.doesNotMatch(PAGE, /<textarea[^>]* autocomplete=/);
  for (const [style, expected] of [['-moz-appearance', 'off'], ['-webkit-appearance', undefined]]) {
    assert.equal(openPage(SIGNED_IN, {}, { styles: [style] }).get('question-box').autocomplete, expected, style);
  }
});

// ─── Asking and leaving ───
test('an answer: its file gets a line, and the device keeps the id and the name alone', async () => {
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
  assert.deepEqual(Object.fromEntries(page.store), { ...SIGNED_IN, tc_conv_id: 'c3 amy' });
});

test('an answer that comes in after the next sign-in stays with whoever asked', async () => {
  let give;
  const page = openPage(SIGNED_IN, { 'POST /query': new Promise((resolve) => { give = resolve; }) });
  const asking = ask(page, 'Is it paid?');
  page.store.set('tc_token', 'the next one');  // Logout and a sign-in in another window. This one hasn't heard of them
  page.store.set('tc_user', 'ben');
  give([200, { response: 'Yes.', conversation_id: 'c1' }]);
  await asking;
  const next = openPage(Object.fromEntries(page.store), { 'GET /conversations/c1': [200, CONVERSATION] });
  await settled();
  assert.deepEqual([next.asked, inWindow(next)], [['GET /conversations'], [GREETING]]);
});

test('Logout empties the store, tells the other windows and loads the page anew', async () => {
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1 amy', tc_conv_html: 'x' }, {
    'GET /conversations': [200, LIST], 'POST /query': [200, { response: 'Yes.', conversation_id: 'c1' }],
  });
  await settled();
  const boxes = ['login-user', 'login-pin', 'question-box'].map(page.get);
  for (const box of boxes) box.value = 'made up';
  const asking = page.run.sendMessage();
  boxes[2].value = 'made up';
  page.run.doLogout();
  assert.deepEqual([page.store.size, page.told, page.loads], [0, [1000], 1]);
  assert.deepEqual(['login-screen', 'chat-screen'].map((id) => page.get(id).style.display), ['none', 'none']);
  assert.deepEqual(boxes.map((box) => box.value), ['', '', '']);
  assert.deepEqual(['messages', 'conv-list', 'display-name'].map((id) => page.get(id).textContent), ['', '', '']);
  await asking;
  assert.equal(page.store.size, 0);
});

test('Logout in an older browser, whose windows send each other nothing', () => {
  const page = openPage(SIGNED_IN, {}, { older: true });
  page.run.doLogout();
  assert.deepEqual([page.store.size, page.loads], [0, 1]);
});

// `there`: what the other window does to the store that both share. This one hears of it at once (storage), or when the
// browser, which had kept it, shows it again (pageshow)
for (const [name, kept, there, empty] of [
  ['Logout', SIGNED_IN, (store) => store.clear(), true],
  ['Logout, heard of after the next sign-in', SIGNED_IN,
    (store) => store.set('tc_token', 'the next one').set('tc_conv_id', 'c7 ben'), true],
  ['another conversation', SIGNED_IN, (store) => store.set('tc_conv_id', 'c2 amy'), false],
  ['a sign-in, with nobody signed in here', {}, (store) => store.set('tc_token', 'the next one'), false],
]) {
  test(`in another window: ${name}`, async () => {
    for (const event of ['storage', 'pageshow']) {
      const answers = { 'GET /conversations': [200, LIST] };
      const page = openPage(kept, answers);
      await settled();
      page.get('question-box').value = 'made up';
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
      assert.equal(left.join('') + page.get('question-box').value === '', empty, event);
      assert.deepEqual([[...page.store], page.told], [stored, []], event);
      page.heard.pageshow();  // Somebody left the page before it had loaded anew, and comes back to it
      assert.equal(page.loads, empty ? 2 : 0, event);
    }
  });
}

test('an ended sign-in does the same once', async () => {
  const page = openPage({ ...SIGNED_IN, tc_conv_id: 'c1 amy' }, {
    'GET /conversations': [401, {}], 'GET /conversations/c1': [401, {}],
  });
  await settled();
  assert.deepEqual([page.store.size, page.told, page.loads], [0, [1000], 1]);
  const anew = openPage({ tc_conv_id: 'c1', tc_conv_html: 'x' });
  await settled();
  assert.deepEqual([anew.asked, anew.loads, anew.store.size], [[], 0, 0]);
});

// ─── sw.js ───
// `stored`: the names of the stores that are there already
async function startWorker(stored) {
  const heard = {};
  const worker = { stores: new Map(stored.map((name) => [name, 'an older page'])), loaded: [], asked: [], online: true };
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
    // As in a browser: like the request that is given, with what is asked for beside it
    Request: class { constructor(request, how) { Object.assign(this, request, how); } },
    fetch: async (request) => {
      if (!worker.online) throw new Error('offline');
      worker.asked.push([request.url, request.cache]);
      return 'from the network';
    },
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
  const worker = await startWorker(['clemens-chat-v6']);
  assert.deepEqual([...worker.stores], [['clemens-chat-v7', 'stored: /']]);
  assert.deepEqual(worker.loaded, ['https://chat.example/']);
  assert.equal(worker.skipped, true);
});

// A device renews the page it has stored only when sw.js has a new version. So whoever changes the page gives sw.js a new
// one, and writes both here: the version, and the page's sum as `git hash-object index.html` prints it
test('sw.js: its version goes up with every change of the page', () => {
  const page = PAGE.replaceAll('\r\n', '\n');
  const sum = createHash('sha1').update(`blob ${Buffer.byteLength(page)}\0${page}`).digest('hex');
  assert.deepEqual([read('sw.js').match(/CACHE = '([^']+)'/)[1], sum],
    ['clemens-chat-v7', '3a883f93283c63497bbfe27191a1d9170edf0f98']);
});

test('sw.js: a first visit loads nothing again', async () => {
  assert.deepEqual((await startWorker([])).loaded, []);
});

test('sw.js: the page comes from the network, without one the stored page', async () => {
  const worker = await startWorker([]);
  assert.equal(await worker.get('navigate'), 'from the network');
  assert.deepEqual(worker.asked, [['https://chat.example/', 'no-cache']]);  // The newest page, whatever the browser has stored
  worker.online = false;
  assert.equal(await worker.get('navigate'), 'stored: /');
});

test('sw.js: everything else is left to the browser', async () => {
  assert.equal(await (await startWorker([])).get('cors'), 'left to the browser');
});
