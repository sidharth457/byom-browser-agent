// Everything the extension remembers lives in chrome.storage.local on this machine.

export const DEFAULT_SETTINGS = {
  mode: 'risky', // 'ask' = confirm every page-changing action; 'risky' = only submits, deletes, payments…; 'auto' = act without asking (payments and passwords still ask)
  realInput: false, // real mouse and keyboard through chrome.debugger (optional permission)
  maxSteps: 30,
  customInstructions: '',
};

export async function loadState() {
  const data = await chrome.storage.local.get(['connections', 'activeId', 'settings']);
  const connections = Array.isArray(data.connections) ? data.connections : [];
  const activeId = connections.some((c) => c.id === data.activeId) ? data.activeId : connections[0]?.id || null;
  return { connections, activeId, settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) } };
}

export const saveConnections = (connections) => chrome.storage.local.set({ connections });
export const setActive = (activeId) => chrome.storage.local.set({ activeId });
export const saveSettings = (settings) => chrome.storage.local.set({ settings });

export function newId() {
  return 'c_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}
