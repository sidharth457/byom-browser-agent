// End-to-end test: loads the real extension in Chrome for Testing, points it at a scripted
// mock model server, and checks that the agent really reads and operates a page.
//
//   node test/e2e.mjs            (set CHROME_PATH to a Chromium / Chrome for Testing binary if needed)

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { EXTENSION, HERE, launch, sleep } from './harness.mjs';

// --------------------------------------------------------------------------- mock model

const requests = [];
let streamed = 0;
const unexpected = [];
let PORT = 0;
const fixture = (s) => `http://127.0.0.1:${PORT}/fixture.html?s=${s}`;
const refOf = (text, pattern) => Number((new RegExp(`\\[(\\d+)\\] ${pattern}`).exec(text) || [])[1]);

/** Decides the next move from what has happened so far. Returns { calls: [[name, args]] } or { text }. */
function brain({ prompt, results, toolNames }) {
  const n = results.length;
  if (/single word: ready/.test(prompt)) return { text: 'ready' };
  if (/report_status tool/.test(prompt)) return { calls: [['report_status', { status: 'ok' }]] };

  if (/SCENARIO-A\b/.test(prompt)) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('A') }]] };
    if (n === 1) return { calls: [['read_page', {}]] };
    const page = results[1].text;
    if (n === 2)
      return {
        text: 'Filling in the form.',
        calls: [
          ['type', { ref: refOf(page, 'textbox "Your name"'), text: 'Ada', press_enter: true }], // Enter must not submit this form: it has two text fields and no submit button
          ['select_option', { ref: refOf(page, 'select "Colour"'), value: 'green' }],
          ['click', { ref: refOf(page, 'checkbox "Subscribe to updates"') }],
          ['click', { ref: refOf(page, 'button "Shadow action"') }],
          ['click', { ref: refOf(page, 'clickable "Div button"') }],
        ],
      };
    if (n === 7) return { calls: [['click', { ref: refOf(page, 'button "Greet"') }]] };
    if (n === 8) return { calls: [['scroll', { direction: 'top' }], ['read_page', { viewport_only: true }]] };
    if (n === 10 && toolNames.includes('screenshot')) return { calls: [['screenshot', {}]] };
    return { text: 'RESULT ' + (/Hello,[^\n]*/.exec(results[9].text) || ['(greeting not found)'])[0] };
  }
  if (prompt.includes('SCENARIO-ASK')) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('ASK') }]] };
    if (n === 1) return { calls: [['read_page', { filter: 'interactive' }]] };
    if (n === 2) return { calls: [['click', { ref: refOf(results[1].text, 'button "Greet"') }]] };
    return { text: 'ACK ' + (/declined/.test(results[2].text) ? 'declined' : 'ran') };
  }
  if (prompt.includes('SCENARIO-TEXT')) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('TEXT') }]] };
    if (n === 1) return { calls: [['get_page_text', {}]] };
    return { text: 'TEXT-OK ' + (/secret word is marmalade/.test(results[1].text) ? 'read' : 'missing') };
  }
  if (prompt.includes('SCENARIO-CLAUDE')) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('CLAUDE') }]] };
    if (n === 1) return { calls: [['read_page', {}], ['list_tabs', {}]] };
    return { text: `CLAUDE-OK ${/marmalade/.test(results[1].text) ? 'read' : 'missing'} ${/you are here/.test(results[2].text) ? 'tabs' : 'notabs'}` };
  }
  if (prompt.includes('SCENARIO-ENTER')) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('ENTER') }]] };
    if (n === 1) return { calls: [['read_page', { filter: 'interactive' }]] };
    const search = refOf(results[1].text, 'textbox "Search the site"');
    if (n === 2) return { calls: [['type', { ref: search, text: 'cats', press_enter: true }]] };
    if (n === 3) return { calls: [['click', { ref: search }], ['read_page', { filter: 'interactive' }]] };
    const again = refOf(results[4].text, 'textbox "Search the site"');
    return { text: `ENTER ${/navigated to .*fixture\.html\?q=cats/.test(results[2].text) ? 'submitted' : 'x'} ${/No element \[\d+\]/.test(results[3].text) ? 'stale-ref-refused' : 'x'} ${again > search ? 'fresh-refs' : 'x'}` };
  }
  if (prompt.includes('SCENARIO-MORE')) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('MORE') }]] };
    if (n === 1) return { calls: [['read_page', {}]] };
    const page = results[1].text;
    if (n === 2) return { calls: [['click', { ref: refOf(page, 'button "Buried button"') }]] };
    if (n === 3) return { calls: [['click', { ref: refOf(page, 'button "Trusted only"') }]] };
    if (n === 4) return { calls: [['click', { ref: refOf(page, 'button "Frame button"') }]] };
    if (n === 5) return { calls: [['click', { ref: refOf(page, 'button "Reveal later"') }]] };
    if (n === 6) return { calls: [['wait', { text: 'Revealed later' }]] };
    if (n === 7) return { calls: [['read_page', {}]] };
    if (n === 8) return { calls: [['find', { query: 'footer text' }]] };
    return { text: 'MORE-DONE' };
  }
  if (prompt.includes('SCENARIO-REAL')) {
    if (n === 0) return { calls: [['open_tab', { url: fixture('REAL') }]] };
    if (n === 1) return { calls: [['read_page', {}]] };
    const page = results[1].text;
    if (n === 2) return { calls: [['click', { ref: refOf(page, 'button "Trusted only"') }]] };
    if (n === 3) return { calls: [['hover', { ref: refOf(page, 'button "Products menu"') }]] };
    if (n === 4) return { calls: [['find', { query: 'Widgets' }]] };
    if (n === 5) return { calls: [['type', { ref: refOf(page, 'textbox "Your name"'), text: 'Grace' }]] };
    if (n === 6) return { calls: [['click', { ref: refOf(page, 'button "Buried button"') }]] };
    if (n === 7) return { calls: [['click', { ref: refOf(page, 'button "Frame button"') }]] };
    return { text: 'REAL-DONE' };
  }
  if (prompt.includes('SCENARIO-BLOCKED')) {
    if (n === 0) return { calls: [['read_page', {}], ['navigate', { url: 'javascript:alert(1)' }]] };
    return { text: `BLOCKED ${/cannot read or control/.test(results[0].text) ? 'internal' : 'x'} ${/Only http and https/.test(results[1].text) ? 'scheme' : 'x'}` };
  }
  return { text: 'I have no script for that.' };
}

const text = (content) => (typeof content === 'string' ? content : (content || []).map((p) => p.text || '').join(''));

function factsFromOpenAI(body) {
  const names = {};
  const results = [];
  let prompt = '';
  for (const m of body.messages) {
    if (m.role === 'user' && !prompt) prompt = text(m.content);
    if (m.role === 'assistant') for (const tc of m.tool_calls || []) names[tc.id] = tc.function.name;
    if (m.role === 'tool') results.push({ name: names[m.tool_call_id], text: text(m.content) });
    if (m.role === 'user') for (const r of text(m.content).matchAll(/<tool_result name="([^"]+)">\n([\s\S]*?)\n<\/tool_result>/g)) results.push({ name: r[1], text: r[2] });
  }
  return { prompt, results, toolNames: (body.tools || []).map((t) => t.function.name) };
}

function factsFromAnthropic(body) {
  const names = {};
  const results = [];
  let prompt = '';
  for (const m of body.messages) {
    for (const b of m.content) {
      if (m.role === 'user' && b.type === 'text' && !prompt) prompt = b.text;
      if (b.type === 'tool_use') names[b.id] = b.name;
      if (b.type === 'tool_result') results.push({ name: names[b.tool_use_id], text: text(b.content) });
    }
  }
  return { prompt, results, toolNames: (body.tools || []).map((t) => t.name) };
}

let callCounter = 0;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/frame.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(readFileSync(path.join(HERE, 'frame.html')));
  }
  if (url.pathname === '/fixture.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(readFileSync(path.join(HERE, 'fixture.html')));
  }
  if (url.pathname === '/favicon.ico') {
    res.writeHead(404);
    return res.end();
  }
  if (url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock-small' }, { id: 'mock-large' }] }));
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  if (!Array.isArray(body.messages)) {
    unexpected.push(`${req.method} ${req.url} ${raw.slice(0, 200)} ${JSON.stringify(req.headers)}`);
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'bad request to mock' } }));
  }
  const anthropic = url.pathname === '/v1/messages';
  requests.push({ path: url.pathname, headers: req.headers, body });
  const facts = anthropic ? factsFromAnthropic(body) : factsFromOpenAI(body);
  const move = brain(facts);
  const calls = (move.calls || []).map(([name, args]) => ({ id: `call_${++callCounter}`, name, args }));
  let reply;
  if (anthropic) {
    const content = [];
    if (move.text) content.push({ type: 'text', text: move.text });
    for (const c of calls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
    reply = { id: 'msg_1', type: 'message', role: 'assistant', content, stop_reason: calls.length ? 'tool_use' : 'end_turn' };
  } else if (!body.tools && calls.length) {
    // Text protocol: the model has to write the call itself.
    reply = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `${move.text || 'Next step.'}\n<tool_call>${JSON.stringify({ name: calls[0].name, arguments: calls[0].args })}</tool_call>` } }] };
  } else {
    const message = { role: 'assistant', content: move.text || null };
    if (calls.length) message.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
    reply = { choices: [{ finish_reason: calls.length ? 'tool_calls' : 'stop', message }] };
  }
  if (body.stream) return streamReply(res, reply, anthropic);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(reply));
});

/** Sends the same reply as server-sent events, split into small pieces the way real servers do. */
function streamReply(res, reply, anthropic) {
  streamed++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (data, event) => res.write((event ? `event: ${event}\n` : '') + `data: ${JSON.stringify(data)}\n\n`);
  const halves = (str) => [str.slice(0, Math.ceil(str.length / 2)), str.slice(Math.ceil(str.length / 2))];
  if (anthropic) {
    send({ type: 'message_start', message: { id: reply.id, model: 'mock', content: [] } }, 'message_start');
    reply.content.forEach((block, index) => {
      const start = block.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: block.id, name: block.name, input: {} };
      send({ type: 'content_block_start', index, content_block: start }, 'content_block_start');
      for (const part of halves(block.type === 'text' ? block.text : JSON.stringify(block.input))) {
        const delta = block.type === 'text' ? { type: 'text_delta', text: part } : { type: 'input_json_delta', partial_json: part };
        send({ type: 'content_block_delta', index, delta }, 'content_block_delta');
      }
      send({ type: 'content_block_stop', index }, 'content_block_stop');
    });
    send({ type: 'message_delta', delta: { stop_reason: reply.stop_reason } }, 'message_delta');
    send({ type: 'message_stop' }, 'message_stop');
  } else {
    const { message, finish_reason } = reply.choices[0];
    if (message.content) for (const part of halves(message.content)) send({ choices: [{ delta: { content: part } }] });
    (message.tool_calls || []).forEach((tc, index) => {
      const [a, b] = halves(tc.function.arguments);
      send({ choices: [{ delta: { tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: a } }] } }] });
      send({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: b } }] } }] });
    });
    send({ choices: [{ delta: {}, finish_reason }] });
    res.write('data: [DONE]\n\n');
  }
  res.end();
}

// --------------------------------------------------------------------------- the test

let debug = null;
let panelDump = '';
const passed = [];
const check = (name) => {
  passed.push(name);
  console.log('  ✓ ' + name);
};

/** With SHOTS=<dir>, save screenshots of the UI for a visual check. */
async function shot(cdp, session, name, width, height) {
  if (!process.env.SHOTS) return;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, session);
  await sleep(300);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, session);
  writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(data, 'base64'));
  await cdp.send('Emulation.clearDeviceMetricsOverride', {}, session);
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  PORT = server.address().port;
  const base = `http://127.0.0.1:${PORT}`;

  const copy = mkdtempSync(path.join(os.tmpdir(), 'byom-ext-'));
  cpSync(EXTENSION, copy, { recursive: true, filter: (src) => !/[\\/](test|node_modules|\.git)([\\/]|$)/.test(src.slice(EXTENSION.length)) });
  const manifest = JSON.parse(readFileSync(path.join(copy, 'manifest.json'), 'utf8'));
  manifest.permissions.push('debugger');
  writeFileSync(path.join(copy, 'manifest.json'), JSON.stringify(manifest));
  const { cdp, extensionId, close } = await launch(copy);
  debug = cdp;
  try {
    check(`extension loaded (${extensionId})`);
    const ext = (file) => `chrome-extension://${extensionId}/${file}`;

    const connections = [
      { id: 'mock', name: 'Mock OpenAI', type: 'openai', baseUrl: base + '/v1', apiKey: 'test-key', model: 'mock-large', vision: true, toolMode: 'native', headers: '{"X-From": "e2e"}' },
      { id: 'mocktext', name: 'Mock text-only', type: 'openai', baseUrl: base + '/v1', apiKey: '', model: 'mock-small', vision: false, toolMode: 'text', headers: '' },
      { id: 'mockclaude', name: 'Mock Anthropic', type: 'anthropic', baseUrl: base, apiKey: 'test-key', model: 'mock-claude', vision: true, toolMode: 'native', headers: '' },
    ];

    // ---- first run: no model connected
    const panel = await cdp.open(ext('sidepanel.html'));
    cdp.panel = panel;
    await cdp.until(panel, `!!document.querySelector('.empty')`, 'empty state');
    assert.match(await cdp.eval(panel, `document.querySelector('.empty').textContent`), /Connect a model to start/);
    check('side panel opens and asks for a model when none is connected');

    await cdp.eval(panel, `chrome.storage.local.set(${JSON.stringify({ connections, activeId: 'mock', settings: { mode: 'auto', maxSteps: 30, customInstructions: 'Be brief.' } })})`);
    await cdp.until(panel, `document.querySelector('#connection').value === 'mock' && /What should I do/.test(document.querySelector('.empty')?.textContent)`, 'panel picks up the new connection');
    check('panel updates live when a connection is added in settings');

    const ask = async (session, prompt) => {
      await cdp.eval(session, `(() => { document.querySelector('#input').value = ${JSON.stringify(prompt)}; document.querySelector('#composer').requestSubmit(); })()`);
    };
    const finished = (marker) => `document.body.dataset.running !== '1' && [...document.querySelectorAll('.msg.assistant')].some((m) => m.textContent.includes(${JSON.stringify(marker)}))`;
    const lastAnswer = (session) => cdp.eval(session, `[...document.querySelectorAll('.msg.assistant')].pop().textContent`);

    // ---- scenario A: function calling, act without asking
    await ask(panel, 'SCENARIO-A please fill the form');
    await cdp.until(panel, finished('RESULT'), 'scenario A to finish', 40000);
    assert.equal(await lastAnswer(panel), 'RESULT Hello, Ada! Colour: Green. Subscribed: yes');
    check('agent opened a tab, typed, chose an option, ticked a hidden checkbox, clicked, and reported the result');

    const pageA = await cdp.page('fixture.html?s=A');
    assert.equal(await cdp.eval(pageA, `document.querySelector('#out').textContent`), 'Hello, Ada! Colour: Green. Subscribed: yes');
    assert.equal(await cdp.eval(pageA, `document.querySelector('#divbtn').dataset.clicked`), '1');
    check('the page itself changed, through real input/change/click events');

    const a = requests.filter((r) => /SCENARIO-A\b/.test(JSON.stringify(r.body)));
    const factsA = factsFromOpenAI(a[a.length - 1].body);
    const at = (count) => factsFromOpenAI(a.find((r) => factsFromOpenAI(r.body).results.length === count).body).results;
    const fullRead = at(2)[1].text; // taken from the request right after the read, before old snapshots are trimmed
    for (const expected of ['Page: "Agent test page"', '# Agent test page', 'secret word is marmalade', 'textbox "Your name"', 'select "Colour" value="Red" options: Red | Green | Blue', 'checkbox "Subscribe to updates" (not checked)', 'button "Shadow action"', 'clickable "Div button"', 'link "Another page" → /fixture.html?s=other', 'Footer text far below', 'value="•••"'])
      assert.ok(fullRead.includes(expected), `read_page should include ${expected}\n---\n${fullRead}`);
    for (const hidden of ['HIDDEN-TEXT', 'Hidden button', 'hunter2']) assert.ok(!fullRead.includes(hidden), `read_page must not include ${hidden}`);
    check('read_page shows text, fields, closed shadow DOM and div-buttons; hides hidden content and password values');

    const screenRead = at(10)[9].text;
    assert.ok(screenRead.includes('Hello, Ada!') && !screenRead.includes('Footer text far below'), 'viewport_only leaves out off-screen content');
    assert.match(factsA.results[2].text, /Typed "Ada" into \[\d+\] textbox "Your name" value="Ada" \(focused\) and pressed Enter\.$/);
    assert.match(factsA.results[4].text, /It is now checked\.\nResult: the page changed\./);
    assert.match(factsA.results[7].text, /Clicked \[\d+\] button "Greet"\.\nResult: the page changed\./);
    assert.match(fullRead, /^<<<page-content \w+>>>$/m, 'page content is fenced');
    assert.match(factsA.results[3].text, /Selected "Green"/);
    assert.match(factsA.results[1].text, /Earlier page snapshot removed/, 'by the end, the first snapshot has been trimmed from what is sent');
    check('viewport-only reads and action results are accurate, and stale snapshots are trimmed');

    assert.equal(a[0].headers.authorization, 'Bearer test-key');
    assert.equal(a[0].headers['x-from'], 'e2e');
    assert.equal(a[0].headers.origin, undefined, 'no extension Origin header on requests to a local model server');
    assert.match(a[0].body.messages[0].content, /browser agent[\s\S]*Be brief\./);
    assert.match(text(a[0].body.messages[1].content), /SCENARIO-A please fill the form[\s\S]*<browser_context>/);
    assert.ok(a[0].body.tools.some((t) => t.function.name === 'screenshot'));
    const withImage = a[a.length - 1].body.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
    assert.match(withImage.content.find((p) => p.type === 'image_url').image_url.url, /^data:image\/jpeg;base64,.{1000,}/);
    check('requests carry the key, custom headers, system prompt, tab context, tools and a real screenshot');

    assert.equal(await cdp.eval(panel, `document.querySelectorAll('.step.ok').length`), 11);
    assert.equal(await cdp.eval(panel, `document.querySelectorAll('.msg.assistant.streaming').length`), 0, 'no reply is left half-streamed');
    assert.equal(await cdp.eval(panel, `document.querySelectorAll('.step.err, .step.run, .card.error').length`), 0);
    assert.ok(await cdp.eval(panel, `!!document.querySelector('.step img')`));
    check('every step is listed in the panel, with the screenshot');

    await shot(cdp, panel, 'panel-task', 420, 900);

    // ---- restricted pages and unsafe URLs
    await cdp.eval(panel, `document.querySelector('#new').click()`);
    await cdp.send('Target.createTarget', { url: 'chrome://version' }); // becomes the active tab, as if the user were looking at it
    await sleep(500);
    await ask(panel, 'SCENARIO-BLOCKED');
    await cdp.until(panel, finished('BLOCKED'), 'blocked scenario');
    assert.equal(await lastAnswer(panel), 'BLOCKED internal scheme');
    check('browser-internal pages and javascript: URLs are refused with a clear message');

    // ---- covered elements, outcome reporting, cross-site frames, late content, find
    await cdp.eval(panel, `document.querySelector('#new').click()`);
    await ask(panel, 'SCENARIO-MORE');
    await cdp.until(panel, finished('MORE-DONE'), 'more scenario', 40000);
    const more = requests.filter((r) => JSON.stringify(r.body).includes('SCENARIO-MORE'));
    const moreAt = (count) => factsFromOpenAI(more.find((r) => factsFromOpenAI(r.body).results.length === count).body).results;
    const firstRead = moreAt(2)[1].text;
    assert.match(firstRead, /--- embedded frame from localhost:\d+ ---[\s\S]*Inside the partner frame[\s\S]*\[\d+\] button "Frame button"/);
    assert.match(moreAt(3)[2].text, /^Not clicked: \[\d+\] button "Buried button" is covered by \[\d+\] dialog "Cookie consent"/);
    assert.match(moreAt(4)[3].text, /Clicked \[\d+\] button "Trusted only"\.\nResult: no visible change/);
    assert.match(moreAt(5)[4].text, /Clicked \[\d+\] button "Frame button"\.\nResult: the page changed\./);
    assert.match(moreAt(6)[5].text, /Result: no visible change/);
    assert.match(moreAt(7)[6].text, /^"Revealed later" is on the page:/);
    const secondRead = moreAt(8)[7].text;
    assert.match(secondRead, /Lines starting with \* are new since your last read_page \(1\)/);
    assert.match(secondRead, /^\*\[\d+\] button "Revealed later"$/m);
    assert.match(moreAt(9)[8].text, /1 match for "footer text":[\s\S]*Footer text far below/);
    const pageMore = await cdp.page('fixture.html?s=MORE');
    assert.equal(await cdp.eval(pageMore, `document.querySelector('#out').textContent`), 'Nothing yet', 'a synthetic click does not pass for a real one');
    check('covered clicks are refused by name, outcomes are honest, cross-site frames are read and clicked, late content is marked new, find searches the page');

    // ---- real mouse and keyboard through chrome.debugger
    await cdp.eval(panel, `chrome.storage.local.get('settings').then(({ settings }) => chrome.storage.local.set({ settings: { ...settings, realInput: true } }))`);
    await sleep(300);
    await cdp.eval(panel, `document.querySelector('#new').click()`);
    await ask(panel, 'SCENARIO-REAL');
    await cdp.until(panel, finished('REAL-DONE'), 'real input scenario', 40000);
    const real = requests.filter((r) => JSON.stringify(r.body).includes('SCENARIO-REAL'));
    const realAt = (count) => factsFromOpenAI(real.find((r) => factsFromOpenAI(r.body).results.length === count).body).results;
    assert.ok(real[0].body.tools.some((t) => t.function.name === 'hover'), 'hover is offered with real input on');
    assert.match(realAt(3)[2].text, /Clicked \[\d+\] button "Trusted only" \(real mouse click\)\.\nResult: the page changed\./);
    assert.match(realAt(4)[3].text, /Moved the mouse over \[\d+\] button "Products menu"[\s\S]*Result: the page changed\./);
    assert.match(realAt(5)[4].text, /link "Widgets"/);
    assert.match(realAt(6)[5].text, /Typed "Grace" into \[\d+\] textbox "Your name" \(real keyboard\)\./);
    assert.match(realAt(7)[6].text, /^Not clicked: .* covered by \[\d+\] dialog "Cookie consent"/);
    assert.match(realAt(8)[7].text, /Clicked \[\d+\] button "Frame button"\.\nResult: the page changed\./, 'cross-site frame falls back to the in-frame click');
    const pageReal = await cdp.page('fixture.html?s=REAL');
    assert.equal(await cdp.eval(pageReal, `document.querySelector('#out').textContent`), 'Trusted click received');
    assert.equal(await cdp.eval(pageReal, `document.querySelector('#name').value`), 'Grace');
    await cdp.eval(panel, `chrome.storage.local.get('settings').then(({ settings }) => chrome.storage.local.set({ settings: { ...settings, realInput: false } }))`);
    check('real input: trusted clicks, hover menus and real typing work, covered clicks are still refused, frames fall back');

    // ---- Enter key and refs across page loads
    await cdp.eval(panel, `document.querySelector('#new').click()`);
    await ask(panel, 'SCENARIO-ENTER');
    await cdp.until(panel, finished('ENTER'), 'enter scenario');
    assert.equal(await lastAnswer(panel), 'ENTER submitted stale-ref-refused fresh-refs');
    check('Enter submits a one-field search form (and not a multi-field one); refs from an old page are refused, never reused');

    // ---- scenario ASK: approvals
    await cdp.eval(panel, `(() => { const m = document.querySelector('#mode'); m.value = 'ask'; m.dispatchEvent(new Event('change')); document.querySelector('#new').click(); })()`);
    await ask(panel, 'SCENARIO-ASK');
    const card = `document.querySelector('.card.ask:not(.done)')`;
    await cdp.until(panel, `${card} && /Open a new tab/.test(${card}.textContent)`, 'approval for open_tab');
    assert.equal(requests.filter((r) => JSON.stringify(r.body).includes('SCENARIO-ASK')).length, 1, 'nothing runs while waiting for approval');
    await cdp.eval(panel, `${card}.querySelector('[data-decision=allow]').click()`);
    await cdp.until(panel, `${card} && /Click button "Greet"/.test(${card}.textContent)`, 'approval for the click (reading did not need one)');
    assert.match(await cdp.eval(panel, `${card}.textContent`), /on 127\.0\.0\.1/);
    await shot(cdp, panel, 'panel-approval', 420, 700);
    await cdp.eval(panel, `${card}.querySelector('[data-decision=deny]').click()`);
    await cdp.until(panel, finished('ACK'), 'ask scenario to finish');
    assert.equal(await lastAnswer(panel), 'ACK declined');
    const pageAsk = await cdp.page('fixture.html?s=ASK');
    assert.equal(await cdp.eval(pageAsk, `document.querySelector('#out').textContent`), 'Nothing yet');
    check('ask mode: page-changing actions wait for approval, reads do not, and a declined click never happens');

    // ---- scenario TEXT: a model with no function calling
    await cdp.eval(panel, `(() => { const m = document.querySelector('#mode'); m.value = 'auto'; m.dispatchEvent(new Event('change')); const c = document.querySelector('#connection'); c.value = 'mocktext'; c.dispatchEvent(new Event('change')); document.querySelector('#new').click(); })()`);
    await ask(panel, 'SCENARIO-TEXT');
    await cdp.until(panel, finished('TEXT-OK'), 'text scenario to finish');
    assert.equal(await lastAnswer(panel), 'TEXT-OK read');
    const t = requests.filter((r) => JSON.stringify(r.body).includes('SCENARIO-TEXT'));
    assert.ok(t.every((r) => !('tools' in r.body) && r.headers.authorization === undefined));
    assert.match(t[0].body.messages[0].content, /# Tools[\s\S]*- get_page_text:/);
    assert.ok(!t[0].body.messages[0].content.includes('- screenshot:'), 'no screenshot tool for a model without vision');
    check('text protocol drives the browser with a model that has no function calling');

    // ---- scenario CLAUDE: Anthropic wire format
    await cdp.eval(panel, `(() => { const c = document.querySelector('#connection'); c.value = 'mockclaude'; c.dispatchEvent(new Event('change')); document.querySelector('#new').click(); })()`);
    await ask(panel, 'SCENARIO-CLAUDE');
    await cdp.until(panel, finished('CLAUDE-OK'), 'anthropic scenario to finish');
    assert.equal(await lastAnswer(panel), 'CLAUDE-OK read tabs');
    const c = requests.filter((r) => r.path === '/v1/messages');
    assert.equal(c[0].headers['x-api-key'], 'test-key');
    assert.equal(c[0].headers['anthropic-version'], '2023-06-01');
    assert.equal(c[0].headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.ok(c[0].body.system.includes('browser agent') && c[0].body.max_tokens > 0 && c[0].body.tools[0].input_schema);
    const grouped = c[c.length - 1].body.messages.filter((m) => m.role === 'user' && m.content.filter((b) => b.type === 'tool_result').length === 2);
    assert.equal(grouped.length, 1, 'parallel tool results go back in one user message');
    check('Anthropic format works end to end');

    // ---- settings page
    const options = await cdp.open(ext('options.html'));
    await cdp.until(options, `document.querySelectorAll('.conn').length === 3`, 'settings page lists the connections');
    assert.ok(await cdp.eval(options, `document.querySelector('.conn.active').textContent.includes('In use')`));
    await cdp.eval(options, `[...document.querySelectorAll('.conn')][0].querySelector('.actions button').click()`);
    await cdp.until(options, `/can call tools/.test(document.querySelector('.conn .result').textContent)`, 'connection test result');
    await cdp.eval(options, `[...document.querySelectorAll('.conn')][0].querySelectorAll('.field button')[1].click()`);
    await cdp.until(options, `/2 models found/.test(document.querySelector('.conn .result').textContent)`, 'model list');
    await cdp.eval(options, `(() => { document.querySelector('#preset').value = 'ollama'; document.querySelector('#add').click(); })()`);
    await cdp.until(options, `document.querySelectorAll('.conn').length === 4`, 'a new connection card');
    const stored = await cdp.eval(options, `chrome.storage.local.get('connections').then((d) => d.connections[3])`);
    assert.deepEqual([stored.type, stored.baseUrl, stored.apiKey, stored.toolMode, stored.compact], ['openai', 'http://localhost:11434/v1', '', 'text', true]);
    await shot(cdp, options, 'settings', 1000, 1400);
    check('settings: test connection, load models and add-from-preset all work');

    assert.ok(streamed > 20, `replies were streamed (${streamed})`);
    assert.deepEqual(cdp.errors, [], 'no uncaught errors in the extension pages');
    check('no uncaught errors in any extension page');
    console.log(`\n${passed.length} checks passed.`);
  } catch (error) {
    if (debug && debug.panel) panelDump = await Promise.race([debug.eval(debug.panel, `document.querySelector('#log').innerText`), sleep(2000)]).catch(() => '');
    throw error;
  } finally {
    server.close();
    await close();
    rmSync(copy, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    if (panelDump) console.error('\nPanel when it failed:\n' + panelDump);
    console.error('\nFAILED: ' + (error.stack || error));
    if (unexpected.length) console.error('\nUnexpected requests to the mock server:\n- ' + unexpected.join('\n- '));
    if (debug && debug.errors.length) console.error('\nErrors seen in extension pages:\n- ' + debug.errors.join('\n- '));
    process.exit(1);
  },
);
