// Service worker: toolbar button opens the side panel, first install opens settings,
// and requests to model servers on this machine or network are sent without an Origin header.

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Local model servers (Ollama, LM Studio and others) refuse requests that carry a browser
// extension's Origin header, because they cannot tell an extension from a random web page.
// The user chose to connect this extension to them, so its own requests to local addresses
// go out the way a desktop app's would: with no Origin. Only this extension's requests are
// affected, and only to local hosts.
const RULE_ID = 1;
const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[^.]+\.local|[^.]+)$/i;

async function syncLocalOriginRule() {
  const { connections = [] } = await chrome.storage.local.get('connections');
  const hosts = new Set(['localhost', '127.0.0.1']);
  for (const connection of connections) {
    try {
      const host = new URL(connection.baseUrl).hostname;
      if (LOCAL_HOST.test(host)) hosts.add(host);
    } catch (_) {
      /* not a URL yet: the user is still typing */
    }
  }
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [RULE_ID],
    addRules: [
      {
        id: RULE_ID,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'origin', operation: 'remove' }] },
        condition: { initiatorDomains: [chrome.runtime.id], requestDomains: [...hosts], resourceTypes: ['xmlhttprequest'] },
      },
    ],
  });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await syncLocalOriginRule().catch(console.error);
  if (reason !== 'install') return;
  const { connections } = await chrome.storage.local.get('connections');
  if (!connections || !connections.length) chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(() => syncLocalOriginRule().catch(console.error));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.connections) syncLocalOriginRule().catch(console.error);
});
