// Try the extension against a REAL model on a local test page.
//
//   MODEL=llama3.1:8b node test/live.mjs                               (Ollama on localhost)
//   BASE_URL=https://api.openai.com/v1 API_KEY=sk-... MODEL=<id> node test/live.mjs
//   API_FORMAT=anthropic BASE_URL=https://api.anthropic.com API_KEY=sk-ant-... MODEL=<id> node test/live.mjs
//   TOOL_MODE=text MODEL=<id> node test/live.mjs                        (models without function calling)
//
// The key is only placed in a throwaway browser profile that is deleted afterwards.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { HERE, launch, sleep } from './harness.mjs';

const model = process.env.MODEL;
if (!model) {
  console.error('Set MODEL, e.g. MODEL=llama3.1:8b node test/live.mjs');
  process.exit(2);
}
const connection = {
  id: 'live',
  name: 'Live test',
  type: process.env.API_FORMAT === 'anthropic' ? 'anthropic' : 'openai',
  baseUrl: process.env.BASE_URL || 'http://localhost:11434/v1',
  apiKey: process.env.API_KEY || '',
  model,
  vision: process.env.VISION === '1',
  toolMode: process.env.TOOL_MODE === 'text' ? 'text' : 'native',
  compact: process.env.COMPACT === '1',
  headers: '',
};
const TASK = process.env.TASK || 'Type the name Ada into the name field and click the Greet button. Then tell me exactly what the page says in reply, and what the secret word on the page is.';

const server = http.createServer((req, res) => {
  if (!req.url.startsWith('/fixture.html')) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(readFileSync(path.join(HERE, 'fixture.html')));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const fixture = `http://127.0.0.1:${server.address().port}/fixture.html`;

const { cdp, extensionId, close } = await launch();
let ok = false;
try {
  const panel = await cdp.open(`chrome-extension://${extensionId}/sidepanel.html`);
  await cdp.until(panel, `!!document.querySelector('.empty')`, 'the panel to load');
  await cdp.eval(panel, `chrome.storage.local.set(${JSON.stringify({ connections: [connection], activeId: 'live', settings: { mode: 'auto', maxSteps: 20, customInstructions: '' } })})`);
  await cdp.until(panel, `document.querySelector('#connection').value === 'live'`, 'the panel to load the connection');
  const page = await cdp.open(fixture); // now the active tab, as if you were looking at it
  await sleep(500);

  console.log(`Model: ${model} via ${connection.baseUrl} (${connection.type}, ${connection.toolMode} tools)\nTask:  ${TASK}\n`);
  const started = Date.now();
  await cdp.eval(panel, `(() => { document.querySelector('#input').value = ${JSON.stringify(TASK)}; document.querySelector('#composer').requestSubmit(); })()`);
  await cdp.until(panel, `document.body.dataset.running === '1'`, 'the run to start', 5000);
  await cdp.until(panel, `document.body.dataset.running !== '1'`, 'the model to finish', Number(process.env.TIMEOUT || 240) * 1000);

  const transcript = await cdp.eval(panel, `[...document.querySelector('#log').children].map((el) => (el.classList.contains('step') ? '  ' + (el.classList.contains('ok') ? '✓ ' : '✕ ') + el.querySelector('.label').textContent + (el.classList.contains('err') ? '  → ' + el.querySelector('pre').textContent.slice(0, 160) : '') : el.classList.contains('user') ? 'YOU: ' + el.textContent : el.classList.contains('assistant') ? 'MODEL: ' + el.innerText : '[' + el.innerText.replace(/\\n/g, ' | ') + ']')).join('\\n')`);
  console.log(transcript);
  const out = await cdp.eval(page, `document.querySelector('#out').textContent`);
  const answer = await cdp.eval(panel, `[...document.querySelectorAll('.msg.assistant')].map((m) => m.innerText).join('\\n')`);
  const acted = out.startsWith('Hello, Ada!');
  const read = /marmalade/i.test(answer);
  console.log(`\nTook ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`${acted ? '✓' : '✕'} The page now says: ${JSON.stringify(out)}`);
  console.log(`${read ? '✓' : '✕'} The answer ${read ? 'includes' : 'does not include'} the secret word`);
  if (cdp.errors.length) console.log('Errors in extension pages:\n- ' + cdp.errors.join('\n- '));
  ok = acted && read;
} catch (error) {
  console.error('FAILED: ' + (error.stack || error));
} finally {
  server.close();
  await close();
}
process.exit(ok ? 0 : 1);
