// Shared by the end-to-end tests: start Chrome for Testing with the extension loaded and
// talk to it over the Chrome DevTools Protocol. No dependencies (Node 22+ for WebSocket).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const EXTENSION = path.resolve(HERE, '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
      for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
        for (const app of ['Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'Chromium.app/Contents/MacOS/Chromium']) {
          const candidate = path.join(cache, dir, arch, app);
          if (existsSync(candidate)) return candidate;
        }
      }
    }
  }
  throw new Error('No Chromium found. Set CHROME_PATH to a Chrome for Testing or Chromium binary (branded Chrome no longer accepts --load-extension).');
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.errors.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async open(url) {
    const { targetId } = await this.send('Target.createTarget', { url });
    return this.attach(targetId);
  }
  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Runtime.enable', {}, sessionId);
    return sessionId;
  }
  async eval(sessionId, expression) {
    const out = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result.value;
  }
  async until(sessionId, expression, what, timeout = 20000) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await this.eval(sessionId, expression).catch(() => null);
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
      await sleep(100);
    }
  }
  async page(urlPart) {
    const { targetInfos } = await this.send('Target.getTargets');
    const target = targetInfos.filter((t) => t.type === 'page' && t.url.includes(urlPart)).pop();
    assert.ok(target, `no open page matching ${urlPart}`);
    return this.attach(target.targetId);
  }
}


/** Start the browser with the extension loaded. Returns { cdp, extensionId, close }. */
export async function launch(extensionPath = EXTENSION, { headless = true } = {}) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'byom-e2e-'));
  const flags = [
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--load-extension=${extensionPath}`, `--disable-extensions-except=${extensionPath}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank',
  ];
  if (headless) flags.unshift('--headless=new');
  const chrome = spawn(findChrome(), flags, { stdio: 'ignore' });
  const close = async () => {
    chrome.kill();
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  };
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    const debugPort = readFileSync(portFile, 'utf8').split('\n')[0];
    const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });
    const cdp = new CDP(ws);
    let extensionId = '';
    for (let i = 0; i < 100 && !extensionId; i++) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      // Chrome for Testing ships a component extension of its own, so match ours by its worker file.
      const worker = targetInfos.find((t) => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url));
      if (worker) extensionId = new URL(worker.url).host;
      else await sleep(100);
    }
    assert.ok(extensionId, 'the extension service worker started');
    return { cdp, extensionId, close };
  } catch (error) {
    await close();
    throw error;
  }
}
