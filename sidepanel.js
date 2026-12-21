// The side panel: chat UI wired to the agent loop.

import { Agent } from './src/agent.js';
import { Browser } from './src/browser.js';
import { chat } from './src/providers.js';
import { loadState, saveSettings, setActive } from './src/storage.js';

const $ = (id) => document.getElementById(id);
const log = $('log');

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child != null) el.append(child);
  return el;
}

// --------------------------------------------------------------------------- small markdown
// Built with DOM nodes only, so nothing a model or a web page writes is ever parsed as HTML.

function inline(text) {
  const out = [];
  const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>)\]]+)/g;
  let last = 0;
  let m;
  while ((m = pattern.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(h('code', {}, m[1].slice(1, -1)));
    else if (m[2]) out.push(h('strong', {}, m[2].slice(2, -2)));
    else if (m[4]) out.push(h('a', { href: m[4], target: '_blank', rel: 'noopener noreferrer' }, m[3]));
    else if (m[5]) out.push(h('a', { href: m[5], target: '_blank', rel: 'noopener noreferrer' }, m[5]));
    last = pattern.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function markdown(text) {
  const root = document.createDocumentFragment();
  // Models sometimes echo the page-content markers; they mean nothing to the user.
  const parts = String(text).replace(/<<<\s*(end-)?page-content[^>]*>>>/gi, '').split(/```[^\n]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2) {
      root.append(h('pre', {}, h('code', {}, part.replace(/\n$/, ''))));
      return;
    }
    let list = null;
    let para = [];
    const endPara = () => {
      if (para.length) root.append(h('p', {}, inline(para.join(' '))));
      para = [];
    };
    for (const line of part.split('\n')) {
      const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
      const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
      if (bullet) {
        endPara();
        const ordered = /^\s*\d/.test(line);
        if (!list || (list.tagName === 'OL') !== ordered) root.append((list = h(ordered ? 'ol' : 'ul')));
        list.append(h('li', {}, inline(bullet[1])));
        continue;
      }
      list = null;
      if (heading) {
        endPara();
        root.append(h('p', {}, h('strong', {}, inline(heading[1]))));
      } else if (!line.trim()) endPara();
      else para.push(line.trim());
    }
    endPara();
  });
  return root;
}

// --------------------------------------------------------------------------- state

let state = await loadState();
const active = () => state.connections.find((c) => c.id === state.activeId) || null;
const browser = new Browser({ getSettings: () => state.settings });
const steps = new Map();
let statusRow = null;
let streaming = null; // the assistant bubble that is filling in while the model replies
let pendingApproval = null;

function scrollDown() {
  log.scrollTop = log.scrollHeight;
}

function add(node) {
  const empty = log.querySelector('.empty');
  if (empty) empty.remove();
  if (statusRow && statusRow.isConnected) log.insertBefore(node, statusRow);
  else log.append(node);
  scrollDown();
  return node;
}

const ui = {
  status(kind) {
    if (statusRow) statusRow.remove();
    statusRow = null;
    if (kind === 'idle') return;
    const text = kind === 'thinking' ? 'Thinking' : kind === 'waiting' ? 'Waiting for your OK' : 'Working on the page';
    statusRow = h('div', { class: 'status' }, kind === 'waiting' ? null : h('span', { class: 'dots' }, h('span'), h('span'), h('span')), text);
    log.append(statusRow);
    scrollDown();
    refreshWhere();
  },
  stream(text) {
    if (!text) return;
    if (!streaming) streaming = add(h('div', { class: 'msg assistant streaming' }));
    streaming.replaceChildren(markdown(text));
    scrollDown();
  },
  assistant(text) {
    const bubble = streaming;
    streaming = null;
    if (!text) {
      if (bubble) bubble.remove();
      return;
    }
    if (bubble) {
      bubble.classList.remove('streaming');
      bubble.replaceChildren(markdown(text));
    } else add(h('div', { class: 'msg assistant' }, markdown(text)));
  },
  toolStart({ id, label }) {
    const row = h('details', { class: 'step run' }, h('summary', {}, h('span', { class: 'mark' }, '●'), h('span', { class: 'label' }, label)));
    steps.set(id, row);
    add(row);
  },
  toolEnd({ id, ok, text, image }) {
    const row = steps.get(id);
    if (!row) return;
    row.className = 'step ' + (ok ? 'ok' : 'err');
    row.querySelector('.mark').textContent = ok ? '✓' : '✕';
    const shown = String(text || '');
    row.append(h('pre', {}, shown.length > 3000 ? shown.slice(0, 3000) + '\n…' : shown));
    if (image) row.append(h('img', { src: image, alt: 'Screenshot the agent took' }));
    steps.delete(id);
  },
  approve({ label, site, reason, always }) {
    return new Promise((resolve) => {
      const card = h('div', { class: 'card ask' });
      const decide = (decision, note) => {
        if (!pendingApproval) return;
        pendingApproval = null;
        card.classList.add('done');
        card.querySelector('.row').replaceWith(h('div', { class: 'sub' }, note));
        resolve(decision);
      };
      card.append(
        h('div', { class: 'title' }, label),
        h('div', { class: 'sub' }, [site ? `on ${site}` : 'The agent wants to do this.', reason ? ` · Asking because ${reason}.` : ''].join('')),
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'primary', 'data-decision': 'allow', onclick: () => decide('allow', 'Allowed') }, 'Allow'),
          always ? null : h('button', { 'data-decision': 'allow_all', onclick: () => decide('allow_all', 'Allowed, along with the rest of this task') }, 'Allow all for this task'),
          h('button', { 'data-decision': 'deny', onclick: () => decide('deny', 'Declined') }, 'Decline'),
        ),
      );
      pendingApproval = { cancel: () => decide('deny', 'Stopped') };
      add(card);
    });
  },
  notice(text, kind) {
    if (kind === 'error') {
      add(h('div', { class: 'card error' }, h('div', { class: 'title' }, 'The model request failed'), h('div', { class: 'sub' }, text), h('div', { class: 'row' }, h('button', { onclick: (e) => again(e, 'Retrying') }, 'Try again'), h('button', { class: 'quiet', onclick: openSettings }, 'Open settings'))));
    } else if (kind === 'limit' || kind === 'guard') {
      add(h('div', { class: 'card' }, h('div', { class: 'title' }, text), h('div', { class: 'sub' }, kind === 'guard' ? 'It stopped because it was not making progress. Continue to let it try again, or give it a hint.' : 'It stops here so a long task cannot run away. Continue if it was on the right track.'), h('div', { class: 'row' }, h('button', { class: 'primary', onclick: (e) => again(e, 'Continuing') }, 'Continue'))));
    } else {
      add(h('div', { class: 'status' }, text));
    }
  },
};

const agent = new Agent({ browser, chat, getConnection: active, getSettings: () => state.settings, ui });

// --------------------------------------------------------------------------- actions

function setRunning(running) {
  $('send').textContent = running ? 'Stop' : 'Send';
  $('send').classList.toggle('primary', !running);
  $('connection').disabled = running;
  document.body.dataset.running = running ? '1' : '';
}

async function runTask(start) {
  setRunning(true);
  try {
    const result = await start();
    if (result && result.reason === 'stopped') ui.notice('Stopped.', 'info');
  } finally {
    setRunning(false);
    refreshWhere();
  }
}

function again(event, note) {
  if (agent.running) return;
  event.target.closest('.card').classList.add('done');
  event.target.closest('.row').replaceWith(h('div', { class: 'sub' }, note));
  runTask(() => agent.resume());
}

function submit(text) {
  text = text.trim();
  if (!text || agent.running) return;
  if (!active()) return openSettings();
  add(h('div', { class: 'msg user' }, text));
  $('input').value = '';
  autosize();
  runTask(() => agent.send(text));
}

function stop() {
  agent.stop();
  if (pendingApproval) pendingApproval.cancel();
}

function openSettings() {
  chrome.runtime.openOptionsPage();
}

function newChat() {
  stop();
  streaming = null;
  agent.reset();
  steps.clear();
  log.replaceChildren();
  renderEmpty();
}

// --------------------------------------------------------------------------- rendering

function renderHeader() {
  const select = $('connection');
  select.replaceChildren(...state.connections.map((c) => h('option', { value: c.id, selected: c.id === state.activeId }, `${c.name}${c.model ? ' · ' + c.model : ''}`)));
  if (!state.connections.length) select.append(h('option', { value: '' }, 'No model connected'));
  $('mode').value = ['ask', 'risky', 'auto'].includes(state.settings.mode) ? state.settings.mode : 'risky';
}

function renderEmpty() {
  if (log.children.length) return;
  if (!state.connections.length) {
    log.append(h('div', { class: 'empty' }, h('h2', {}, 'Connect a model to start'), h('div', {}, 'Use a hosted API, a model running on your machine, or your own endpoint.'), h('div', { class: 'chips' }, h('button', { class: 'primary', onclick: openSettings }, 'Open settings'))));
    return;
  }
  const ideas = ['Summarise this page', 'What can I do on this page?', 'Find the contact details on this page'];
  log.append(h('div', { class: 'empty' }, h('h2', {}, 'What should I do?'), h('div', {}, 'I can read the page you are on, click, type and move between pages.'), h('div', { class: 'chips' }, ideas.map((idea) => h('button', { onclick: () => submit(idea) }, idea)))));
}

async function refreshWhere() {
  try {
    const tab = agent.running ? await browser.tab() : await browser.attach();
    $('where').textContent = tab ? `${agent.running ? 'Working in' : 'On'}: ${tab.title || tab.url || 'this tab'}` : '';
  } catch (_) {
    $('where').textContent = '';
  }
}

function autosize() {
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight + 2, 160) + 'px';
}

// --------------------------------------------------------------------------- events

$('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  if (agent.running) stop();
  else submit($('input').value);
});
$('input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!agent.running) submit($('input').value);
  }
});
$('input').addEventListener('input', autosize);
// A model on this machine starts reading the instructions while you type (see Agent.warm).
const warm = () => {
  if (!agent.running) agent.warm();
};
$('input').addEventListener('focus', warm);
$('input').addEventListener('input', warm);
$('new').addEventListener('click', newChat);
$('settings').addEventListener('click', openSettings);
$('connection').addEventListener('change', (event) => {
  state.activeId = event.target.value || null;
  setActive(state.activeId);
  warm();
});
$('mode').addEventListener('change', (event) => {
  state.settings = { ...state.settings, mode: event.target.value };
  saveSettings(state.settings);
});

chrome.storage.onChanged.addListener(async (_changes, area) => {
  if (area !== 'local') return;
  state = await loadState();
  renderHeader();
  warm();
  if (log.querySelector('.empty')) {
    log.replaceChildren();
    renderEmpty();
  }
});
chrome.tabs.onActivated.addListener(() => {
  if (!agent.running) refreshWhere();
});
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.title || change.status === 'complete') refreshWhere();
});

renderHeader();
renderEmpty();
refreshWhere();
$('input').focus();
warm();
