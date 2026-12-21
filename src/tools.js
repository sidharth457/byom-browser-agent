// The tools the model can call. Schemas are plain JSON Schema so they work with every provider.

const ref = { type: 'integer', description: 'Element ref number from the most recent read_page, e.g. 12 for [12].' };

export const TOOLS = [
  {
    name: 'read_page',
    description:
      'Read the current page: its title, URL, scroll position, visible text, and every interactive element with a ref like [12]. Call this before acting on a page and again after anything that changes it. Refs stay valid until the page changes.',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['all', 'interactive'], description: "'all' (default) includes page text; 'interactive' lists only links, buttons and fields, which is shorter." },
        viewport_only: { type: 'boolean', description: 'Only what is currently on screen. Useful on very long pages and after scrolling.' },
      },
    },
  },
  {
    name: 'find',
    description: 'Search the whole page for text, including parts read_page cut off or that are off screen. Returns the matching lines with their element refs.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Words to look for. Case does not matter.' } }, required: ['query'] },
  },
  {
    name: 'get_page_text',
    description: 'Get the readable text of the page (the article or main content), without element refs. Best for reading or summarising long pages. Returns up to 12,000 characters from `start`.',
    parameters: { type: 'object', properties: { start: { type: 'integer', description: 'Character offset to continue from when a previous call was cut off. Default 0.' } } },
  },
  {
    name: 'click',
    description: 'Click an element by its ref. Use for links, buttons, checkboxes, radio buttons, tabs and menu items. The result says whether the page navigated, changed (and what appeared), or did not change.',
    parameters: {
      type: 'object',
      properties: { ref, force: { type: 'boolean', description: 'Click even if another element seems to cover it. Only after you have checked the page.' } },
      required: ['ref'],
    },
  },
  {
    name: 'type',
    description: 'Type text into a text field, text area or rich-text editor. Replaces what is there unless clear is false.',
    parameters: {
      type: 'object',
      properties: {
        ref,
        text: { type: 'string', description: 'The text to enter.' },
        clear: { type: 'boolean', description: 'Replace the current contents (default true). Set false to append.' },
        press_enter: { type: 'boolean', description: 'Press Enter afterwards, e.g. to submit a search.' },
      },
      required: ['ref', 'text'],
    },
  },
  {
    name: 'fill_form',
    description:
      'Fill several form fields in one step: text fields, text areas, dropdowns, checkboxes and radio buttons. Much faster than one type call per field. It does not submit: click the submit button afterwards. For a checkbox or radio button, value "true" checks it and "false" unchecks it.',
    parameters: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'The fields to fill, in order.',
          items: {
            type: 'object',
            properties: { ref: { type: 'integer', description: 'Element ref from read_page.' }, value: { type: 'string', description: 'Text to enter, option to choose, or "true"/"false" for a checkbox.' } },
            required: ['ref', 'value'],
          },
        },
      },
      required: ['fields'],
    },
  },
  {
    name: 'select_option',
    description: 'Choose an option in a native dropdown (a "select" element) by its visible label or value.',
    parameters: { type: 'object', properties: { ref, value: { type: 'string', description: 'The option label or value to choose.' } }, required: ['ref', 'value'] },
  },
  {
    name: 'hover',
    realInput: true,
    description: 'Move the mouse over an element, for menus and tooltips that open on hover.',
    parameters: { type: 'object', properties: { ref }, required: ['ref'] },
  },
  {
    name: 'press_key',
    description: 'Press a key on the focused element: Enter, Escape, Tab, Backspace, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, or a single character. With real input on, chords such as Control+A also work.',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: 'scroll',
    description: 'Scroll the page (or its main scrolling area) by about one screen, or scroll a specific element into view.',
    parameters: {
      type: 'object',
      properties: { direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'], description: 'Default down.' }, ref: { type: 'integer', description: 'Scroll this element into view instead.' } },
    },
  },
  {
    name: 'navigate',
    description: 'Load a URL in the current tab.',
    parameters: { type: 'object', properties: { url: { type: 'string', description: 'An http(s) URL. A bare domain such as example.com is fine.' } }, required: ['url'] },
  },
  { name: 'go_back', description: 'Go back one page in the current tab.', parameters: { type: 'object', properties: {} } },
  {
    name: 'open_tab',
    description: 'Open a URL in a new tab and continue working there.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  { name: 'list_tabs', description: 'List the open tabs in this window with their ids, titles and URLs.', parameters: { type: 'object', properties: {} } },
  {
    name: 'switch_tab',
    description: 'Switch to another open tab by id (from list_tabs) and continue working there.',
    parameters: { type: 'object', properties: { tab_id: { type: 'integer' } }, required: ['tab_id'] },
  },
  {
    name: 'wait',
    description: 'Wait for the page to update. With text, wait until that text appears on the page (up to 10 seconds) and say whether it did.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to wait for.' }, seconds: { type: 'number', description: '1 to 10. Default 2, or the time limit when waiting for text.' } },
    },
  },
  {
    name: 'screenshot',
    vision: true,
    description: 'Take a picture of the visible part of the page. Use when layout, images or charts matter and read_page is not enough.',
    parameters: { type: 'object', properties: {} },
  },
];

// Tools that change a page or where the browser is. In "ask first" mode each one needs the user's OK.
export const MUTATING = new Set(['click', 'type', 'fill_form', 'select_option', 'press_key', 'navigate', 'go_back', 'open_tab']);

// Tool results that are large and go stale as soon as the page changes.
export const SNAPSHOT_TOOLS = new Set(['read_page', 'get_page_text', 'find', 'screenshot']);

export function toolsFor(connection, settings = {}) {
  return TOOLS.filter((t) => (!t.vision || connection.vision) && (!t.realInput || settings.realInput)).map(({ vision, realInput, ...tool }) => tool);
}
