# Octo-Lamp

> Ask once. Every AI answers. One combined answer comes back.

Octo-Lamp is a bring-your-own-key, multi-model AI chat app. You type one question, optionally with photos, video, PDFs, documents or a voice note. Octo-Lamp sends it in parallel to every AI provider you have connected. It then asks one of those models to merge the replies into a single **Combined answer**. Each model's own reply stays available in its own tab and card.

It has no framework, no build step and no database. The whole app is one static page (`index.html`) plus a tiny optional serverless proxy.

---

## Contents

1. [Description](#description)
2. [Features](#features)
3. [Architecture](#architecture)
4. [Workflow](#workflow)
5. [Supported providers](#supported-providers)
6. [Attachments](#attachments)
7. [Security and privacy model](#security-and-privacy-model)
8. [Getting started](#getting-started)
9. [Project structure](#project-structure)
10. [Customising](#customising)
11. [Limitations and known issues](#limitations-and-known-issues)

---

## Description

Different models are good at different things. One is better at code, one at live web search, one at reading images. You normally have to open several sites and compare by hand. Octo-Lamp does this in one place.

1. You connect the providers you have API keys for.
2. You ask one question.
3. All selected models answer at the same time.
4. A synthesis step keeps what the models agree on, resolves conflicts by reasoning, drops repetition, and returns one answer. It never says which model said what.
5. You can still open any model's raw answer, or chat with a single model in its own tab.

The design principle is **your keys, your browser, no accounts**. Octo-Lamp cannot log into ChatGPT or Claude on your behalf, because those sites block embedding and no site can read another domain's session. It uses official API keys instead. They are kept in your browser's `localStorage` and are never stored on a server.

---

## Features

- **Fan-out and fusion.** Parallel queries to up to 8 model tabs, then a single synthesised answer.
- **Per-model tabs.** Each provider has its own persistent-in-session conversation with history.
- **Multimodal input.** Photos, camera capture, video (frame sampling), PDFs, Office files, code and text files, and voice notes. Drag and drop, paste, paperclip and camera buttons are all supported.
- **Graceful degradation.** If a model cannot take an attachment type, it is told what it missed and the card shows a ⚠ note. Other models still answer.
- **Key-to-model guard.** Keys with a recognisable prefix (for example `sk-ant-`, `AIza`, `xai-`, `pplx-`) are refused for any other provider. The format is checked before any network call.
- **Key verification.** On Connect, the key is checked against the provider's free "list models" endpoint.
- **Automatic model selection.** You only enter a key. Octo-Lamp asks the provider which models the key can use and picks the best chat model. If a model later fails with "not available", it re-picks and retries once.
- **Choice of fusion model.** Pick which connected model writes the combined answer, or leave it on auto.
- **Source citations.** Perplexity's web sources are collected and shown as links under the answer.
- **Works with or without a backend.** The same code runs on a serverless proxy, or directly in the browser.
- **Responsive UI.** Dark glass design, mobile drawer navigation, reduced-motion support, and a lightweight built-in Markdown renderer with copy buttons for code.

---

## Architecture

### Overview

```mermaid
flowchart LR
    subgraph Browser["Browser (index.html, no framework)"]
        UI["UI layer<br/>sidebar tabs, composer,<br/>fusion view, model cards"]
        ST["State<br/>store (localStorage),<br/>hist, runs, busy"]
        ATT["Attachment pipeline<br/>image resize, video frames,<br/>PDF, Office text, voice"]
        ORCH["Orchestrator<br/>runFusion / runSingle / ask"]
        CORE_B["OctoLampCore (embedded copy)"]
    end

    subgraph Edge["Vercel (optional)"]
        FN["api/chat.js<br/>stateless function, 60 s"]
        CORE_S["core.js"]
    end

    subgraph Providers["AI providers"]
        OAI["OpenAI"]
        ANT["Anthropic"]
        GEM["Google Gemini<br/>(and AI Studio)"]
        GRK["xAI Grok"]
        PPX["Perplexity"]
        DSK["DeepSeek"]
        V0["v0"]
    end

    UI --> ORCH
    ATT --> ORCH
    ST <--> ORCH
    ORCH -- "POST /api/chat" --> FN
    FN --> CORE_S
    ORCH -. "fallback: no backend,<br/>file:// or static host" .-> CORE_B
    CORE_S --> Providers
    CORE_B -. "direct, CORS permitting" .-> Providers
```

### Components

| Component | File | Responsibility |
|---|---|---|
| **UI and state** | `index.html` | Rendering (plain template strings), `localStorage` store, per-model history, fusion runs, event handling. |
| **Attachment pipeline** | `index.html` | Client-side processing: image downscale to JPEG, video frame sampling, PDF and audio to base64, `.docx/.pptx/.xlsx` text extraction through JSZip loaded on demand from cdnjs. |
| **Orchestrator** | `index.html` (`ask`, `runFusion`, `runSingle`, `post`) | Fan-out with `Promise.all`, error and model-retry handling, fusion prompt assembly, proxy-or-direct routing. |
| **Core** | `core.js` (same code embedded in `index.html`) | Provider adapters, key rules, verification, transcription, model auto-pick, error classification. Universal module: `module.exports` on Node, `window.OctoLampCore` in the browser. |
| **Proxy** | `api/chat.js` | Thin Vercel function: POST only, `Cache-Control: no-store`, parses JSON and calls `core.handle()`. |
| **Hosting config** | `vercel.json` | 60 s function timeout and security headers (`nosniff`, `no-referrer`, `X-Frame-Options: DENY`). |

### The core module (`core.js`)

`handle(body)` is the single entry point. It returns `{ status, json }` and supports three actions:

| Action | Purpose |
|---|---|
| `chat` (default) | Validates and cleans messages, maps them to the provider's wire format, calls the provider, and returns `{ text, sources, skipped }`. |
| `verify` | Calls the provider's list-models endpoint to validate the key, then picks the best chat model with `pickModel`. Perplexity and v0 have no free list-models call, so a 1-token chat probe is used instead. |
| `transcribe` | Voice note to text. OpenAI uses Whisper (`whisper-1`). Gemini uses a transcription prompt on `generateContent`. |

Provider adapters:

| Wire format | Providers | Notes |
|---|---|---|
| OpenAI-compatible `chat/completions` | OpenAI, Grok, Perplexity, DeepSeek, v0 | Images as `image_url` data URIs, PDFs as `file` parts. Perplexity `search_results` and `citations` are turned into source links. |
| Anthropic Messages | Claude | Images as `image` blocks, PDFs as `document` blocks, `max_tokens: 4096`. Adds the `anthropic-dangerous-direct-browser-access` header only when running in a browser. |
| Gemini `generateContent` | Gemini and Google AI Studio | Images and PDFs as `inlineData`, `systemInstruction` for the system prompt. Blocked prompts are reported. |

Safety limits: at most 40 messages, 150,000 characters and 24 attachments per request. Timeout is 55 s per call. Model names must match `^[\w.:\-\/]{1,100}$`.

### State model

```text
store (persisted in localStorage "octo-lamp.v1")
 ├─ keys    { providerId: apiKey }
 ├─ models  { providerId: auto-picked model id }
 ├─ picked  { providerId: false }   // models toggled off for fusion
 └─ synth   providerId or ""        // chosen fusion model

in memory only (lost on reload)
 ├─ hist  { providerId: [messages] }  // per-tab conversation
 ├─ runs  [ { display, chips, res{}, synth } ]   // fusion transcript
 ├─ atts  [ pending attachments ]
 └─ busy  Set of providers with in-flight requests
```

---

## Workflow

### 1. Connecting a model

```mermaid
sequenceDiagram
    actor U as User
    participant UI as index.html
    participant C as core.js (proxy or browser)
    participant P as Provider

    U->>UI: Paste API key, press Connect
    UI->>UI: keyCheck(): format and cross-provider guard
    alt Key looks like another provider's key
        UI-->>U: "API key incorrect, looks like a Claude key..."
    else Key plausible
        UI->>C: action=verify
        C->>C: keyCheck() again, before any network call
        C->>P: GET list models (or 1-token probe for Perplexity and v0)
        P-->>C: model list or 401
        C->>C: pickModel() chooses best chat model
        C-->>UI: ok, checked, pick
        UI->>UI: Save key and model in localStorage
        UI-->>U: "Connected, key verified"
    end
```

### 2. Asking a question (Fusion tab)

```mermaid
sequenceDiagram
    actor U as User
    participant UI as Orchestrator
    participant M1 as Model A
    participant M2 as Model B
    participant S as Fusion model

    U->>UI: Prompt + attachments + Enter
    UI->>UI: prepare(): transcribe voice, merge text files into the prompt, collect image, video-frame and PDF parts
    par Fan-out (Promise.all)
        UI->>M1: question + attachments it can accept
        UI->>M2: question + attachments it can accept
    end
    M1-->>UI: answer or error
    M2-->>UI: answer or error
    alt 2 or more answers succeeded
        UI->>S: SYS_FUSE prompt + question + each answer (truncated)
        S-->>UI: one combined answer
    else exactly 1 answer succeeded
        UI->>UI: Use that answer as the combined answer
    else none succeeded
        UI-->>U: Error summary, per-model reasons
    end
    UI-->>U: Combined answer + per-model cards + sources
```

Step by step:

1. **Prepare.** Voice notes are transcribed first, using an OpenAI or Gemini key. Text-like files are inlined into the prompt as fenced blocks. Images, video frames and PDFs become attachment parts.
2. **Fan-out.** Every selected, connected model gets the same message in parallel. Each call goes to `/api/chat`, and falls back to the direct in-browser path if the proxy is missing (404 or 405) or unreachable.
3. **Per-model post-processing.** Each provider adapter drops attachments the model cannot take and adds a note to the prompt. Errors are classified as `bad_key`, `model`, `rate`, `timeout` or `network`. A `model` error triggers a re-verify, a re-pick and one retry.
4. **Fusion.** The chosen model, by default Claude, then ChatGPT, then Gemini, then the first selected one, receives the question and up to 7,000 characters of each answer. It uses a system prompt that tells it to keep consensus, resolve conflicts by reasoning, say so if it genuinely cannot tell, and never name individual models.
5. **Render.** The combined answer appears with merged sources. Below it are the per-model cards (latency, errors, skipped-file warnings) and any "Fix key" buttons.

### 3. Chatting with a single model

Open a model's tab. `runSingle` keeps a multi-turn history for that provider (`apiMsgs`). Attachments are only re-sent on the latest user turn, and earlier ones are replaced with a short "not re-sent" note.

### 4. Error handling

| Situation | Behaviour |
|---|---|
| Wrong or rejected key | "API key incorrect" on that model only. A **Fix key** button removes the key and opens its tab. Other models are unaffected. |
| Model name unavailable | Re-list the models for that key, pick a new one, retry once. |
| Rate limit or quota (429) | Reported on that model's card. |
| Timeout (55 s) | Reported on that card. |
| Browser blocked the call (CORS) | Message suggests deploying so requests go through `/api`. |
| Request body too large (413) | "Attachments too large", with a limit of about 4.5 MB on Vercel. |

---

## Supported providers

| Tab | API key from | Default model (fallback) | Images | PDF | Notes |
|---|---|---|---|---|---|
| ChatGPT | platform.openai.com | `gpt-5` | Yes | Yes | Also used for voice transcription |
| Claude | console.anthropic.com | `claude-sonnet-5-5` | Yes | Yes | Preferred fusion model |
| Gemini | aistudio.google.com | `gemini-2.5-flash` | Yes | Yes | Also used for voice transcription |
| Google AI Studio | same Google key | `gemini-2.5-pro` | Yes | Yes | Second tab on the same key, "pro" tier |
| Grok | console.x.ai | `grok-4` | Yes | No | |
| Perplexity | perplexity.ai/settings/api | `sonar` | Yes | No | Live web answers and source links |
| DeepSeek | platform.deepseek.com | `deepseek-chat` | No (text) | No | |
| v0 | v0.dev | `v0-1.5-md` | Yes | No | Requires a premium plan |

The fallback defaults are used only until Connect succeeds. After that, the auto-picked model is used.

---

## Attachments

| Input | Handling |
|---|---|
| Photos and images | Resized in the browser and re-encoded as JPEG, then sent to vision-capable models |
| Video | Up to 200 MB accepted. 2 to 8 frames are sampled and sent as images. The audio track is not included. |
| Voice note | Recorded in the browser (max 4 min), transcribed on send, then included as text for every model |
| PDF (up to 2.4 MB) | Sent natively to ChatGPT, Claude and Gemini. Other models are told it was skipped. |
| `.docx`, `.pptx`, `.xlsx` | Text extracted in the browser (JSZip is loaded from cdnjs on first use) and pasted into the prompt |
| Text, code, CSV, JSON, logs and similar | Read as text (up to 200,000 characters per file) and pasted into the prompt |

Total encoded attachment payload is capped at about **3.3 MB** per message to fit Vercel's 4.5 MB body limit. Raise `MAXB64` in `index.html` when self-hosting elsewhere.

---

## Security and privacy model

- Keys are held in the browser's `localStorage`. They are sent with each request to `/api/chat`, forwarded to the provider, and not stored or logged by the function.
- **Key guard.** `keyCheck()` runs in the browser on entry, again on load (mismatched saved keys are purged), and again inside `core.handle()` before any network call. A key with a recognisable prefix can therefore never be sent to the wrong vendor. Keys with no known prefix (for example v0 keys) cannot be classified, so they are only checked by the provider itself.
- The proxy is stateless and sets `Cache-Control: no-store`.
- Responses use a small Markdown renderer that escapes HTML first, and only allows `http(s)` links, opened with `rel="noopener noreferrer"`.
- `vercel.json` adds `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.
- "Forget all keys" clears every saved key and auto-picked model, with a two-tap confirmation.
- Anything you ask is sent to **every** connected provider, and conversations are subject to each provider's own data policy. Don't connect a provider whose terms you don't accept for a given question.

Because keys live in `localStorage`, any script running on the same origin can read them. Host Octo-Lamp on its own origin, and don't add third-party scripts. The one third-party script it loads is JSZip from cdnjs (only when you attach an Office file), and it currently has no Subresource Integrity hash. See the hardening list below.

If you host a public copy for other people, their keys pass through your Vercel function in transit. Only deploy it for yourself or people who trust you, or have them use the static, direct-browser mode.

### Hardening checklist

- Add an `integrity="sha384-..."` and `crossorigin="anonymous"` attribute to the JSZip script tag, or bundle JSZip into the project.
- Add rate limiting or a firewall rule (for example Vercel's WAF) on `/api/chat`. The endpoint has no login, so anyone who finds the URL can relay requests through it with their own keys and use up your function quota.
- Add a `Content-Security-Policy` header in `vercel.json` that limits `connect-src` and `script-src` to the hosts the app actually uses.
- In `core.js`, look up providers with `Object.prototype.hasOwnProperty.call(...)` so names like `constructor` are rejected up front.

---

## Getting started

### Option A: Deploy to Vercel (recommended)

```bash
npm i -g vercel
cd octo-lamp   # the project folder
vercel             # preview deploy
vercel --prod      # go live
```

You can also push the folder to GitHub and import it at vercel.com/new. There is **no build step and no environment variables**. Serve over HTTPS (Vercel does) so the microphone and camera work.

### Option B: Static host or local file

Open `index.html` directly, or upload it to any static host. Requests then run straight from the browser through the embedded copy of `core.js`. Some providers block direct browser calls (CORS), and those tabs show a clear message. Anthropic is supported directly through its browser-access header.

### Option C: Local development

```bash
npx vercel dev     # serves index.html and api/chat.js together
# or
npx serve .        # static only, uses direct browser mode
```

Requires Node 18 or newer.

### First run

1. Open the app and click **Get a key** on any provider card.
2. Paste the key and press **Connect**. You should see "key verified ✓".
3. Connect two or more providers for fusion. With only one connected, its answer is shown directly.
4. Type a question in the Fusion tab and press Enter. `Ctrl/Cmd+K` focuses the input.

---

## Project structure

```text
octo-lamp/
├── index.html      # entire UI + app logic + an embedded copy of core.js
├── core.js         # provider adapters, key rules, verify/transcribe/chat
├── api/
│   └── chat.js     # Vercel serverless wrapper around core.handle()
├── vercel.json     # function timeout (60 s) and security headers
├── package.json    # metadata only, Node >= 18, no dependencies
└── README.md
```

---

## Customising

- **Add an OpenAI-compatible provider.** Add its URL to `OPENAI_COMPAT`, its display name to `NAMES`, and its capabilities to `VISION` (and `PDF` if relevant) in `core.js`. Add an entry to the `P` array in `index.html`. Optionally add a key prefix in `candidates()` and a rule in `PREFS` for model auto-picking and a `verifyRequest` case.
- **Change model preferences.** Edit `PREFS` in `core.js`.
- **Change fusion behaviour.** Edit `SYS_FUSE` and the truncation limits in `runFusion` (`index.html`).
- **Raise the upload limit.** Edit `MAXB64` and the per-file limits in `fill()`.
- **Keep the two copies of `core.js` in sync.** `index.html` embeds a verbatim copy. After editing `core.js`, paste the same change into the `core.js` block in `index.html` (between the `/* ---- core.js` marker and the closing `</script>`).

---

## Limitations and known issues

- **Fusion is single-turn.** Each Fusion question is sent to the models without earlier Fusion turns, so follow-ups don't see previous context. Use a model's own tab for a multi-turn conversation.
- **No persistence of chats.** History and fusion runs live in memory and disappear on reload. Only keys, chosen models and toggles are saved.
- **Request size.** About 3.3 MB of attachments on Vercel's default limit.
- **No streaming.** Answers appear when each model finishes (up to 55 s).
- **Fusion depends on one model.** If the chosen fusion model fails, the raw per-model answers are still shown but there is no automatic fallback to another fuser.
- **The fuser cannot see images.** It relies on the other models' descriptions of them.
- **Cost.** One question costs one request per connected model, plus one fusion request.
- **Duplicated core.** `core.js` exists twice and must be edited in both places.
- **Direct-browser mode** is limited by provider CORS policies.

---

## License

No license is specified in the source. Add one before publishing.
