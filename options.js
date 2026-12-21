// Settings page: manage model connections and agent behaviour.

import { PRESETS, listModels, parseHeaders, testConnection } from './src/providers.js';
import { loadState, newId, saveConnections, saveSettings, setActive } from './src/storage.js';

const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else if (key === 'checked') el.checked = !!value;
    else if (value !== false && value != null) el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child != null) el.append(child);
  return el;
}

let state = await loadState();
let saveTimer = null;

function flashSaved() {
  $('saved').classList.add('on');
  clearTimeout(flashSaved.timer);
  flashSaved.timer = setTimeout(() => $('saved').classList.remove('on'), 1200);
}

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await saveConnections(state.connections);
    flashSaved();
  }, 250);
}

function field(label, control, hint) {
  return [h('label', {}, label), h('div', { class: 'field' }, control), hint ? [h('span'), h('div', { class: 'hint' }, hint)] : null];
}

function card(conn) {
  const result = h('div', { class: 'result' });
  const say = (text, kind) => {
    result.className = 'result ' + (kind || '');
    result.replaceChildren(...[].concat(text));
  };
  const set = (key, value) => {
    conn[key] = value;
    persist();
  };

  const models = h('datalist', { id: 'models-' + conn.id });
  const model = h('input', { type: 'text', list: models.id, value: conn.model || '', placeholder: 'Model id, e.g. the name your provider uses', oninput: (e) => set('model', e.target.value.trim()) });
  const loadModels = h('button', {
    onclick: async () => {
      say('Loading models…');
      try {
        const ids = await listModels(conn);
        models.replaceChildren(...ids.map((id) => h('option', { value: id })));
        say(ids.length ? `${ids.length} models found. Click the model box to pick one.` : 'The endpoint returned no models. Type the model id by hand.', ids.length ? 'good' : '');
        model.focus();
      } catch (error) {
        say(`Could not list models: ${error.message}. You can still type the model id by hand.`, 'bad');
      }
    },
  }, 'Load models');

  const key = h('input', { type: 'password', value: conn.apiKey || '', placeholder: conn.noKey ? 'Not needed for most local servers' : conn.keyHint || 'API key', autocomplete: 'off', oninput: (e) => set('apiKey', e.target.value.trim()) });
  const show = h('button', { onclick: () => { key.type = key.type === 'password' ? 'text' : 'password'; show.textContent = key.type === 'password' ? 'Show' : 'Hide'; } }, 'Show');

  const headers = h('textarea', {
    rows: 2,
    placeholder: '{"X-My-Header": "value"}',
    oninput: (e) => {
      try {
        parseHeaders(e.target.value);
        set('headers', e.target.value);
        say('');
      } catch (_) {
        say('Extra headers must be a JSON object or "Name: value" lines.', 'bad');
      }
    },
  });
  headers.value = conn.headers || '';

  const toolMode = h('select', { onchange: (e) => set('toolMode', e.target.value) }, h('option', { value: 'native' }, 'Function calling (hosted APIs)'), h('option', { value: 'text' }, 'Text protocol (small local models, or no function calling)'));
  toolMode.value = conn.toolMode || 'native';

  const type = h('select', { onchange: (e) => set('type', e.target.value) }, h('option', { value: 'openai' }, 'OpenAI-compatible (/chat/completions)'), h('option', { value: 'anthropic' }, 'Anthropic (/v1/messages)'));
  type.value = conn.type;

  const compact = h('input', { type: 'checkbox', checked: !!conn.compact, onchange: (e) => set('compact', e.target.checked) });

  const test = h('button', {
    onclick: async () => {
      say('Testing…');
      test.disabled = true;
      try {
        const r = await testConnection(conn);
        let window = '';
        if (r.context) {
          window = ` Context window: ${r.context.toLocaleString()} tokens.`;
          if (r.context <= 16384 && !conn.compact) {
            compact.checked = true;
            set('compact', true);
            window += ' That is small, so "Small model" is now on.';
          }
        }
        if (r.tools === 'ok') say(`Connected. The model replied "${r.reply}" and can call tools, so it can drive the browser.${window}`, 'good');
        else if (conn.toolMode === 'text') say(`Connected (reply: "${r.reply}"), but the model did not follow the text tool protocol. It may be too small to act as an agent; it can still chat.`, 'bad');
        else {
          const fix = h('button', { onclick: () => { toolMode.value = 'text'; set('toolMode', 'text'); say('Switched to the text protocol. Test again.'); } }, 'Switch to text protocol');
          say([`Connected (reply: "${r.reply}"), but function calling did not work: ${r.detail} `, fix], 'bad');
        }
      } catch (error) {
        say(error.message, 'bad');
      } finally {
        test.disabled = false;
      }
    },
  }, 'Test');

  const isActive = conn.id === state.activeId;
  return h(
    'div',
    { class: 'conn' + (isActive ? ' active' : '') },
    h('div', { class: 'top' }, h('input', { type: 'text', value: conn.name, 'aria-label': 'Connection name', oninput: (e) => set('name', e.target.value) }), isActive ? h('span', { class: 'hint' }, 'In use') : h('button', { onclick: () => use(conn.id) }, 'Use this')),
    h(
      'div',
      { class: 'grid' },
      field('API format', type),
      field('Base URL', h('input', { type: 'url', value: conn.baseUrl || '', placeholder: 'https://your-server.example/v1', oninput: (e) => set('baseUrl', e.target.value.trim()) }), conn.type === 'openai' ? 'The part before /chat/completions.' : null),
      field('API key', [key, show]),
      field('Model', [model, loadModels]),
      field('Tools', toolMode),
      field('Images', h('label', { style: 'display:flex;gap:8px;align-items:center;color:inherit' }, h('input', { type: 'checkbox', checked: !!conn.vision, onchange: (e) => set('vision', e.target.checked) }), 'This model can see images (lets the agent take screenshots)')),
      field('Small model', h('label', { style: 'display:flex;gap:8px;align-items:center;color:inherit' }, compact, 'Shorter page reads and history, for models with a small context window')),
      field('Extra headers', headers, 'Optional. For gateways or your own apps that need custom headers.'),
    ),
    models,
    h('div', { class: 'actions' }, test, h('button', { class: 'quiet danger', onclick: () => remove(conn.id) }, 'Delete')),
    result,
  );
}

function render() {
  $('connections').replaceChildren(...(state.connections.length ? state.connections.map(card) : [h('p', { class: 'hint' }, 'No models connected yet. Pick a provider below.')]));
}

async function use(id) {
  state.activeId = id;
  await setActive(id);
  flashSaved();
  render();
}

async function remove(id) {
  state.connections = state.connections.filter((c) => c.id !== id);
  if (state.activeId === id) {
    state.activeId = state.connections[0]?.id || null;
    await setActive(state.activeId);
  }
  await saveConnections(state.connections);
  flashSaved();
  render();
}

async function addConnection() {
  const preset = PRESETS.find((p) => p.id === $('preset').value) || PRESETS[0];
  const conn = {
    id: newId(),
    name: preset.id === 'custom' ? 'My model' : preset.label,
    type: preset.type,
    baseUrl: preset.baseUrl,
    apiKey: '',
    model: preset.model || '',
    vision: !!preset.vision,
    toolMode: preset.toolMode || 'native',
    compact: !!preset.noKey && preset.id !== 'custom',
    headers: '',
    noKey: !!preset.noKey,
    keyHint: preset.keyHint || '',
  };
  state.connections.push(conn);
  await saveConnections(state.connections);
  if (!state.activeId) {
    state.activeId = conn.id;
    await setActive(conn.id);
  }
  flashSaved();
  render();
}

// --------------------------------------------------------------------------- behaviour settings

function renderSettings() {
  const mode = ['ask', 'risky', 'auto'].includes(state.settings.mode) ? state.settings.mode : 'risky';
  for (const radio of document.querySelectorAll('input[name=mode]')) radio.checked = radio.value === mode;
  $('realInput').checked = !!state.settings.realInput;
  $('pageContext').checked = state.settings.pageContext !== false;
  $('maxSteps').value = state.settings.maxSteps;
  $('custom').value = state.settings.customInstructions || '';
}

async function updateSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  await saveSettings(state.settings);
  flashSaved();
}

for (const radio of document.querySelectorAll('input[name=mode]')) radio.addEventListener('change', () => radio.checked && updateSettings({ mode: radio.value }));
$('realInput').addEventListener('change', async (e) => {
  if (e.target.checked) {
    // The debugger permission is optional: ask for it only when the user turns this on.
    const granted = await chrome.permissions.request({ permissions: ['debugger'] }).catch(() => false);
    if (!granted) {
      e.target.checked = false;
      return;
    }
  }
  updateSettings({ realInput: e.target.checked });
});
$('pageContext').addEventListener('change', (e) => updateSettings({ pageContext: e.target.checked }));
$('maxSteps').addEventListener('change', (e) => updateSettings({ maxSteps: Math.min(200, Math.max(1, Number(e.target.value) || 30)) }));
$('custom').addEventListener('change', (e) => updateSettings({ customInstructions: e.target.value }));

$('preset').replaceChildren(...PRESETS.map((p) => h('option', { value: p.id }, p.label)));
$('add').addEventListener('click', addConnection);

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || (!changes.activeId && !changes.settings)) return;
  const fresh = await loadState();
  state.activeId = fresh.activeId;
  state.settings = fresh.settings;
  renderSettings();
  if (changes.activeId) render();
});

render();
renderSettings();
