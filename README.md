# BYOM Browser Agent

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE) ![Dependencies: none](https://img.shields.io/badge/dependencies-none-brightgreen.svg) ![Chrome extension: Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-blue.svg)

**An AI agent in your Chrome side panel that reads web pages and uses them for you, running on whichever AI model you choose.**

![The agent, running a local llama3.1:8b model through Ollama, has filled in a catering request form and is asking for permission before sending it](docs/demo.png)

*A real run, not a mock-up: `llama3.1:8b` running locally through Ollama fills in a demo form from one sentence, then stops and asks before it sends anything.*

An open-source alternative to Claude in Chrome and other AI browser agents, without being tied to one provider.

Connect OpenAI, Gemini, Anthropic, Groq, Mistral, DeepSeek, xAI, OpenRouter, a model on your own laptop (Ollama, LM Studio, llama.cpp), or your company's internal AI endpoint. Then tell it what to do in plain English: *"fill in this form"*, *"compare the plans on this page"*, *"find the cancellation setting"*.

It is free and open source (MIT), needs no account or server, collects nothing, and has no build step: load the folder into Chrome and it runs.

---

## Why it's useful

- **Use the model you already have.** An API key you already pay for, a free tier, or a model on your own computer. Switch models from a dropdown and compare them on the same task.
- **Keep data on your machine when it matters.** With a local model, the page text never leaves your laptop. That suits internal tools, client data and anything you'd rather not send to a cloud API.
- **It works with your company's AI setup.** Anything that speaks the common OpenAI chat format works, including internal gateways and proxies. Models without function calling are supported too: the extension describes its tools in the prompt and reads the model's reply.
- **You stay in control.** By default it asks before anything that submits, sends, deletes, grants access or pays. Payments and typing into password or card fields always ask, whatever setting you choose.
- **It's small enough to read.** About 3,000 lines of plain JavaScript with no dependencies. You can audit everything it does in an afternoon, or fork it for your own product.

## Use cases

| You want to… | Try asking |
| --- | --- |
| **Skip repetitive form filling** | "Fill this expense form from these details: …" · "Add these three contacts to the CRM" |
| **Compare things quickly** | "Compare the three plans on this page in a table: price, seats, storage" |
| **Pull data out of a page** | "List every job on this page with title, location and link" |
| **Get answers from long pages** | "Summarise this terms page. Anything about auto-renewal or cancellation fees?" |
| **Find buried settings** | "Find where I turn off email notifications on this site" |
| **Test your own web app** | "Sign up with a test account and tell me anything that breaks or is confusing" |
| **Work with private data** | Point it at a local model and use it on internal dashboards, without any page text going to a cloud API |
| **Evaluate models as agents** | Run the same task on GPT, Gemini, Claude, Llama or Qwen and see which one copes (there's a script for this) |
| **Build on it** | Fork it as the starting point for your own browser agent, product or research project |

## What it can do

- **Read the page:** text, links, buttons, form fields, dialogs, content inside shadow DOM and embedded frames (including payment and widget iframes from other sites).
- **Act on the page:** click, type, fill a whole form in one step, choose dropdown options, press keys, scroll, hover, navigate, go back, open and switch tabs, search the page, and wait for something to appear.
- **See the page:** takes screenshots when you connect a vision model.
- **Know whether an action worked:** after every click or keystroke it reports whether the page went to a new address, changed (and what appeared), or didn't change at all. This stops weaker models from claiming success when nothing happened.
- **Avoid cookie banners and pop-ups:** a click on something covered by a banner or dialog is refused, and the model is told what's in the way.
- **Recover from dynamic pages:** if the site redraws a button, the agent finds it again by its role and name.
- **Stream its replies** as the model writes them, and list every step it takes. Click a step to see exactly what it saw.

## Built for speed

An agent spends most of its time waiting for the model, once per step. So the extension is designed to need fewer steps:

- **The page comes with your message.** The model can act in its very first reply instead of spending a step asking to read the page.
- **Whole forms in one step.** `fill_form` fills text fields, dropdowns and checkboxes in a single call, then tells the model which button submits the form.
- **Several actions per reply.** Models can batch steps. A batch stops at the first failed action or page change, so a half-filled form is never submitted.
- **No extra step after a page change.** Opening a page returns its contents directly.
- **Local models start warm.** While you type, a model on your machine reads the agent's instructions in advance, so your first step doesn't wait for that. History is only trimmed once it gets long, so the model can reuse its cache between steps.
- **Pages count as loaded once they're usable,** without waiting for the last ad or image.

Measured on a MacBook Air (Apple M4, 16 GB) running `llama3.1:8b` in Ollama, filling in and sending a five-field form (repeated runs of each version; the time is the median of the runs that finished):

| | v0.2 | v0.3 |
| --- | --- | --- |
| Median time | 30.1 s | 17.9 s |
| Model calls per task | 9 | 3 to 5 |
| Runs that finished the task | 7 of 9 | 8 of 8 |

**For the fastest setup:** the model's own speed matters most. For everyday tasks, a fast hosted model (a provider built for fast inference, such as Groq, or the smaller "flash" or "mini" tier of a big provider) answers each step far quicker than a large model on a laptop. Locally, keep the model loaded between tasks (`OLLAMA_KEEP_ALIVE=1h`) and leave enough free memory: if the computer starts swapping, every step slows down.

## Safety, built in

An agent in your logged-in browser can do real things, so the guards don't depend on the model behaving well:

- **Three permission modes**, switchable at any time: *Ask if risky* (the default), *Ask every step*, and *Don't ask*. The extension decides what is risky from the page element's own label, so the model and the page can't talk their way past it.
- **Payments and secrets always need you.** Purchases, and typing into password, one-time-code or card fields, always wait for your approval, and "Allow all" doesn't cover them.
- **Passwords never reach the model.** Password, one-time-code and card values are hidden from it.
- **Defences against prompt injection.** Page text is clearly marked as page content, hidden Unicode characters are stripped, and the model is told that only your messages are instructions. This lowers the risk; nothing removes it completely, so keep the default mode on sites you don't trust.
- **It stops going in circles.** Repeating an action that isn't working gets a warning and then a stop. At the step limit it reports honestly what it did and what's left, and offers **Continue**.
- **Stop** ends a task at any moment.

## Quick start

1. Download this repo (**Code → Download ZIP**, then unzip it) or `git clone` it.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode** (top right). Brave and Edge work too.
3. Click **Load unpacked** and choose the `byom-browser-agent` folder.
4. The settings page opens. Pick a provider, paste your key (local models need none), click **Load models**, choose one, and click **Test**.
5. Click the extension's toolbar icon on any page to open the side panel, and type what you want.

## Connect a model

| Provider | What to enter |
| --- | --- |
| OpenAI, Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI | API key, then **Load models** and pick one |
| Anthropic | API key; the model defaults to `claude-opus-5-5` |
| Ollama, LM Studio | Just the model name. **Load models** lists what you have installed |
| Your own app or gateway | A base URL that accepts `POST {base}/chat/completions`, plus an optional key and headers |

**Test** checks two things: that the model answers, and that it can call tools. If the tool check fails, set **Tools** to **Text protocol** and test again. In that mode the extension describes the tools in the prompt and reads calls like `<tool_call>{...}</tool_call>` from the reply, so even a plain chat endpoint can drive the browser.

You can add several connections and switch between them at the top of the side panel.

### Local models

- **No server setup.** Ollama normally rejects requests from browser extensions. The extension handles that for its own requests to local addresses, so you don't need to set `OLLAMA_ORIGINS`.
- **Small model mode** shortens page reads and keeps less history for models with small memory (context windows). **Test** reads the real limit from Ollama, LM Studio or llama.cpp and turns the mode on automatically when the limit is small.
- **Results vary by model.** In this project's tests, `llama3.1:8b` filled a test form correctly in every completed run, but read a detail from the page wrongly about one time in four. Smaller models such as `qwen2.5:3b` failed the task outright. A test script lets you check any model before relying on it (see [Tests](#tests)). Larger models are generally more reliable.

### Real mouse and keyboard (optional)

Some sites ignore simulated clicks. Turn on **Settings → Real mouse and keyboard** and the extension sends input through Chrome's debugger API, so it is indistinguishable from yours. This also enables hover menus and key combinations like `Ctrl+A`. Chrome asks for permission the first time, and shows a "started debugging this browser" bar while a task runs. The extension detaches when the task ends.

## Privacy

- API keys and settings stay in your browser profile (`chrome.storage.local`, not encrypted) and are sent only to the model you're using.
- Page text, and screenshots if you enable them, go only to the model you chose. With a local model, that's your own machine.
- By default, the page you're on is sent with each message, because that saves a step. Turn it off in **Settings → Send the current page with each message** if you often ask about other things.
- Chats aren't saved after the panel closes. There's no analytics, no telemetry and no backend.

## Limits

- No drag-and-drop or file upload yet.
- Chats aren't saved between sessions, and there's no per-site memory or scheduling.
- Up to 4 embedded frames from other sites are read per page. Chrome's own pages (`chrome://`, the Web Store) and its built-in PDF viewer can't be read, which is a browser rule.
- Small local models are much less reliable than large hosted ones. Keep *Ask if risky* on.

## Tests

```bash
npm test                                  # 31 unit tests: wire formats, streaming, text protocol, agent loop, guards, approvals
npm run test:e2e                          # 18 checks: the real extension in Chrome for Testing against a streaming mock model
MODEL=llama3.1:8b node test/live.mjs      # a real model on a local test page (Ollama by default)
```

Requires Node 22+. `test:e2e` and `live.mjs` need Chrome for Testing or Chromium, because branded Chrome no longer accepts `--load-extension`. They look in the Playwright cache, or you can set `CHROME_PATH`. The top of `test/live.mjs` shows how to test hosted APIs.

## How it works

| File | Job |
| --- | --- |
| `manifest.json`, `background.js` | Extension setup, side panel, and the header rule for local model servers |
| `sidepanel.html/js`, `options.html/js`, `ui.css` | The chat panel and the settings page |
| `src/providers.js` | OpenAI-compatible and Anthropic formats, streaming, the text protocol, presets, the connection test |
| `src/agent.js` | The loop (model turn → tools → results), approvals, loop guards, system prompt |
| `src/tools.js` | The tools the model can call |
| `src/browser.js` | Runs tools through Chrome's `tabs`, `scripting` and `debugger` APIs; frames; risk checks |
| `src/page.js` | Runs inside the page: turns it into numbered text the model can act on, and performs actions |

## Credits

Several ideas were inspired by reading other open-source browser agents: [browser-use](https://github.com/browser-use/browser-use), [Nanobrowser](https://github.com/nanobrowser/nanobrowser), BrowserOS, WebBrain, AgentBoard, BrowserKitten and BrowserBee. Examples include reporting each action's outcome, refusing covered clicks, fencing page content against prompt injection, loop guards, and real input through the debugger. Only ideas were taken; the code here is original.

## Contributing

Issues and pull requests are welcome. Good first areas: file upload, saving chat history, per-site instructions, and more languages for the risky-action detector (currently English only). Please run `npm test` and `npm run test:e2e` before opening a PR.

## License

[MIT](LICENSE)

Independent project, not affiliated with or endorsed by Anthropic. Claude is a trademark of Anthropic.
