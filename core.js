/* Octo-Lamp core: provider calls + key rules.
   Runs in two places with the same code:
   - on the server (api/chat.js requires this file), or
   - straight in the browser when there is no /api backend (file:// or any static host). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OctoLampCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const IN_BROWSER = typeof window !== 'undefined' && typeof window.document !== 'undefined';

  const OPENAI_COMPAT = {
    openai: 'https://api.openai.com/v1/chat/completions',
    grok: 'https://api.x.ai/v1/chat/completions',
    perplexity: 'https://api.perplexity.ai/chat/completions',
    deepseek: 'https://api.deepseek.com/chat/completions',
    v0: 'https://api.v0.dev/v1/chat/completions',
  };
  const NAMES = { openai: 'ChatGPT', anthropic: 'Claude', gemini: 'Gemini', grok: 'Grok', perplexity: 'Perplexity', deepseek: 'DeepSeek', v0: 'v0' };
  const HINT = { openai: 'sk-', anthropic: 'sk-ant-', gemini: 'AIza', grok: 'xai-', perplexity: 'pplx-', deepseek: 'sk-' };

  // What each provider can receive. Video arrives as image frames; audio is transcribed first.
  const VISION = { openai: 1, grok: 1, perplexity: 1, v0: 1, anthropic: 1, gemini: 1 };
  const PDF = { openai: 1, anthropic: 1, gemini: 1 };
  const IMG_MIME = /^image\/(jpeg|png|webp|gif)$/;
  const B64 = /^[A-Za-z0-9+/=]+$/;

  const MAX_MESSAGES = 40, MAX_CHARS = 150000, MAX_FILES = 24, TIMEOUT_MS = 55000;

  /* ---------- key rules: a key may only ever be used for the model it belongs to ---------- */
  function candidates(k) {
    if (/^sk-ant-/.test(k)) return ['anthropic'];
    if (/^AIza[\w-]{20,}$/.test(k)) return ['gemini'];
    if (/^xai-/.test(k)) return ['grok'];
    if (/^pplx-/.test(k)) return ['perplexity'];
    if (/^sk-(proj|svcacct|admin)-/.test(k)) return ['openai'];
    if (/^sk-[a-f0-9]{32}$/.test(k)) return ['deepseek'];
    if (/^sk-[A-Za-z0-9]{40,}$/.test(k)) return ['openai'];
    if (/^sk-/.test(k)) return ['openai', 'deepseek'];
    return [];
  }
  // Only rejects keys that are obviously wrong (empty, spaces, or clearly another model's key).
  // Unknown/new key formats are NOT guessed at — the provider itself decides (see "verify").
  function keyCheck(provider, key, label) {
    const k = String(key || '').trim();
    const nm = label || NAMES[provider] || provider;
    if (!k || /\s/.test(k) || k.length < 8) return 'API key incorrect — that doesn’t look like a ' + nm + ' key.';
    const c = candidates(k);
    if (c.length && c.indexOf(provider) === -1) return 'API key incorrect — this looks like a ' + NAMES[c[0]] + ' key, not a ' + nm + ' key. Keys are never shared between models.';
    return null;
  }
  const keyKnown = (provider, key) => candidates(String(key || '').trim()).indexOf(provider) !== -1;

  const BAD_KEY_RE = /incorrect api key|invalid[_ ]api[_ ]key|invalid api key|api key not valid|api_key_invalid|invalid x-api-key|authentication fails|authentication_error|unauthorized|invalid.{0,20}key|key.{0,20}invalid|api key expired/i;
  const isBadKey = e => !!e && (e.status === 401 || BAD_KEY_RE.test(String(e.message || '')));
  const MODEL_RE = /model.{0,60}(not found|not exist|does not exist|not supported|unavailable|no access|do not have access)|not_found_error/i;

  /* ---------- helpers ---------- */
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { const e = new Error('timeout'); e.name = 'AbortError'; reject(e); }, ms);
      promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
    });
  }
  async function call(url, init, signal) {
    // No AbortSignal on purpose: some sandboxed previews proxy fetch() through postMessage, which can't clone it.
    const r = await withTimeout(fetch(url, init), TIMEOUT_MS);
    const raw = await withTimeout(r.text(), TIMEOUT_MS);
    let data; try { data = JSON.parse(raw); } catch (_) { data = { raw }; }
    data = data || {};
    if (!r.ok) {
      const m = (data.error && (data.error.message || data.error)) || data.message || raw.slice(0, 300) || ('HTTP ' + r.status);
      const e = new Error(typeof m === 'string' ? m : JSON.stringify(m));
      e.status = r.status;
      throw e;
    }
    return data;
  }
  const anthHeaders = k => Object.assign(
    { 'content-type': 'application/json', 'x-api-key': k, 'anthropic-version': '2023-06-01' },
    IN_BROWSER ? { 'anthropic-dangerous-direct-browser-access': 'true' } : {});

  function b64ToBytes(b64) {
    if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64');
    const bin = atob(b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  const baseName = n => String(n).replace(/ \(frame \d+\/\d+\)$/, '');
  const safeName = n => String(n).replace(/[^\w. \-]/g, '_').slice(0, 80) || 'file';

  // Perplexity returns `search_results` (title + url) and/or `citations` (urls).
  function collectSources(data) {
    const out = [], seen = new Set();
    const add = (u, t) => {
      if (typeof u === 'string' && /^https?:\/\//i.test(u) && !seen.has(u)) { seen.add(u); out.push({ url: u, title: typeof t === 'string' ? t.slice(0, 120) : '' }); }
    };
    if (Array.isArray(data.search_results)) data.search_results.forEach(s => s && add(s.url, s.title));
    if (Array.isArray(data.citations)) data.citations.forEach(c => (typeof c === 'string' ? add(c) : c && add(c.url, c.title)));
    return out.slice(0, 10);
  }

  // Split a message into text + the attachments this provider can take; list the rest as skipped.
  function prep(m, provider, skipped) {
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    const parts = [];
    let text = m.content;
    const dropped = new Set();
    for (const a of atts) {
      if (!a || typeof a.data !== 'string' || typeof a.mime !== 'string' || typeof a.name !== 'string') continue;
      if (!B64.test(a.data)) continue;
      if (IMG_MIME.test(a.mime) && VISION[provider]) parts.push({ kind: 'image', name: a.name, mime: a.mime, data: a.data });
      else if (a.mime === 'application/pdf' && PDF[provider]) parts.push({ kind: 'pdf', name: a.name, mime: a.mime, data: a.data });
      else dropped.add(baseName(a.name));
    }
    if (dropped.size) {
      const list = Array.from(dropped);
      list.forEach(n => skipped.add(n));
      text += '\n\n[Note: the user also attached ' + list.map(n => '"' + n + '"').join(', ') + ', which this model cannot receive.]';
    }
    return { text, parts };
  }

  /* ---------- automatic model choice (users only enter a key) ---------- */
  const PREFS = {
    openai: [/^gpt-5(\.\d+)?$/, /^gpt-4\.1$/, /^gpt-4o$/, /^gpt-4o-mini$/],
    anthropic: [/^claude-sonnet-[\d-]+$/, /sonnet/, /^claude-/],
    gemini: { flash: [/^gemini-[\d.]+-flash$/, /^gemini-[\d.]+-pro$/], pro: [/^gemini-[\d.]+-pro$/, /^gemini-[\d.]+-flash$/] },
    grok: [/^grok-\d+(\.\d+)?$/, /^grok-/],
    deepseek: [/^deepseek-chat$/],
  };
  const nums = s => (String(s).match(/\d+(?:\.\d+)?/g) || []).map(Number);
  function newestFirst(a, b) {
    const x = nums(a), y = nums(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] || 0) - (x[i] || 0); if (d) return d; }
    return 0;
  }
  // Pick the best chat model from the provider's own model list (null -> keep the default).
  function pickModel(provider, ids, tier) {
    let prefs = PREFS[provider];
    if (provider === 'gemini' && prefs) prefs = prefs[tier === 'pro' ? 'pro' : 'flash'];
    if (!prefs || !ids || !ids.length) return null;
    for (const re of prefs) {
      const m = ids.filter(i => re.test(i));
      if (m.length) return provider === 'anthropic' ? m[0] : m.slice().sort(newestFirst)[0];   // Anthropic lists newest first
    }
    return null;
  }

  /* ---------- actions ---------- */
  function verifyRequest(provider, key) {
    switch (provider) {
      case 'openai': return { url: 'https://api.openai.com/v1/models', headers: { authorization: 'Bearer ' + key } };
      case 'grok': return { url: 'https://api.x.ai/v1/models', headers: { authorization: 'Bearer ' + key } };
      case 'deepseek': return { url: 'https://api.deepseek.com/models', headers: { authorization: 'Bearer ' + key } };
      case 'anthropic': return { url: 'https://api.anthropic.com/v1/models?limit=100', headers: anthHeaders(key) };
      case 'gemini': return { url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', headers: { 'x-goog-api-key': key } };
      default: return null;                      // perplexity / v0 have no free "list models" call
    }
  }

  async function transcribe(body, provider, model, apiKey, signal) {
    const audio = body.audio;
    if (!audio || typeof audio.data !== 'string' || typeof audio.mime !== 'string' || !/^audio\/[\w.+-]+$/.test(audio.mime)) return { status: 400, json: { ok: false, error: 'Bad audio' } };
    if (!B64.test(audio.data)) return { status: 400, json: { ok: false, error: 'Bad audio data' } };
    if (provider === 'openai') {
      const ext = /mp4|m4a/.test(audio.mime) ? 'm4a' : /ogg/.test(audio.mime) ? 'ogg' : /wav/.test(audio.mime) ? 'wav' : /mpeg|mp3/.test(audio.mime) ? 'mp3' : 'webm';
      const fd = new FormData();
      fd.append('file', new Blob([b64ToBytes(audio.data)], { type: audio.mime }), 'voice.' + ext);
      fd.append('model', 'whisper-1');
      const data = await call('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { authorization: 'Bearer ' + apiKey }, body: fd }, signal);
      return { status: 200, json: { ok: true, text: (data.text || '').trim() || '(no speech detected)' } };
    }
    if (provider === 'gemini') {
      const data = await call('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [
          { inlineData: { mimeType: audio.mime, data: audio.data } },
          { text: 'Transcribe this audio verbatim in its original language. Output only the transcript, nothing else.' },
        ] }] }),
      }, signal);
      const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      const text = (parts || []).map(p => p.text || '').join('').trim();
      return { status: 200, json: { ok: true, text: text || '(no speech detected)' } };
    }
    return { status: 400, json: { ok: false, error: 'Transcription needs an OpenAI or Gemini key' } };
  }

  async function chat(body, provider, model, apiKey, signal) {
    const { messages, system } = body;
    if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) return { status: 400, json: { ok: false, error: 'Bad messages' } };
    const clean = messages
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content, attachments: m.role === 'user' ? m.attachments : undefined }));
    if (!clean.length) return { status: 400, json: { ok: false, error: 'No usable messages' } };
    if (clean.reduce((n, m) => n + m.content.length, 0) > MAX_CHARS) return { status: 413, json: { ok: false, error: 'Conversation too long' } };
    if (clean.reduce((n, m) => n + (Array.isArray(m.attachments) ? m.attachments.length : 0), 0) > MAX_FILES) return { status: 413, json: { ok: false, error: 'Too many attachments' } };

    const skipped = new Set();
    let text = '', sources = [];

    if (OPENAI_COMPAT[provider]) {
      const msgs = clean.map(m => {
        if (m.role !== 'user') return { role: m.role, content: m.content };
        const { text: t, parts } = prep(m, provider, skipped);
        if (!parts.length) return { role: 'user', content: t };
        return { role: 'user', content: [{ type: 'text', text: t }].concat(parts.map(p => p.kind === 'image'
          ? { type: 'image_url', image_url: { url: 'data:' + p.mime + ';base64,' + p.data } }
          : { type: 'file', file: { filename: safeName(p.name), file_data: 'data:application/pdf;base64,' + p.data } })) };
      });
      if (system) msgs.unshift({ role: 'system', content: String(system) });
      const data = await call(OPENAI_COMPAT[provider], {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model, messages: msgs }),
      }, signal);
      text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
      sources = collectSources(data);
    } else if (provider === 'anthropic') {
      const msgs = clean.map(m => {
        if (m.role !== 'user') return { role: m.role, content: m.content };
        const { text: t, parts } = prep(m, provider, skipped);
        if (!parts.length) return { role: 'user', content: t };
        return { role: 'user', content: parts.map(p => ({ type: p.kind === 'image' ? 'image' : 'document', source: { type: 'base64', media_type: p.mime, data: p.data } })).concat([{ type: 'text', text: t }]) };
      });
      const payload = { model, max_tokens: 4096, messages: msgs };
      if (system) payload.system = String(system);
      const data = await call('https://api.anthropic.com/v1/messages', { method: 'POST', headers: anthHeaders(apiKey), body: JSON.stringify(payload) }, signal);
      text = (data.content || []).map(b => b.text || '').join('');
    } else if (provider === 'gemini') {
      const payload = { contents: clean.map(m => {
        if (m.role !== 'user') return { role: 'model', parts: [{ text: m.content }] };
        const { text: t, parts } = prep(m, provider, skipped);
        return { role: 'user', parts: parts.map(p => ({ inlineData: { mimeType: p.mime, data: p.data } })).concat([{ text: t }]) };
      }) };
      if (system) payload.systemInstruction = { parts: [{ text: String(system) }] };
      const data = await call('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(payload),
      }, signal);
      const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      text = (parts || []).map(p => p.text || '').join('');
      if (!text && data.promptFeedback && data.promptFeedback.blockReason) text = '(Blocked: ' + data.promptFeedback.blockReason + ')';
    } else {
      return { status: 400, json: { ok: false, error: 'Unknown provider' } };
    }
    return { status: 200, json: { ok: true, text: text || '(empty response)', sources, skipped: Array.from(skipped) } };
  }

  /* ---------- entry point: returns { status, json } ---------- */
  async function handle(body) {
    body = body || {};
    const provider = body.provider;
    const out = (status, json) => ({ status, json });
    if (!NAMES[provider]) return out(400, { ok: false, error: 'Unknown provider' });
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (!apiKey || apiKey.length > 500) return out(400, { ok: false, error: 'Missing or bad API key' });
    const nm = (typeof body.label === 'string' && body.label.trim().slice(0, 40)) || NAMES[provider];

    // Hard rule: the key is checked BEFORE any network call, so it can never be sent to a model it doesn't belong to.
    const kerr = keyCheck(provider, apiKey, nm);
    if (kerr) return out(200, { ok: false, code: 'bad_key', error: kerr });

    const action = body.action || 'chat';
    const model = body.model;
    if (typeof model !== 'string' || !/^[\w.:\-\/]{1,100}$/.test(model)) return out(400, { ok: false, error: 'Bad model name' });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      if (action === 'verify') {
        const v = verifyRequest(provider, apiKey);
        if (!v) {                      // Perplexity / v0: no free "list models" call -> probe with a 1-token chat
          try {
            await call(OPENAI_COMPAT[provider], {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
              body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
            }, ctrl.signal);
            return out(200, { ok: true, checked: true });
          } catch (e) {
            if (isBadKey(e)) throw e;
            if (e && (e.status === 404 || MODEL_RE.test(String(e.message || '')))) return out(200, { ok: true, checked: true });  // key accepted, only the model name is off
            throw e;
          }
        }
        const data = await call(v.url, { method: 'GET', headers: v.headers }, ctrl.signal);
        let ids = [];
        if (Array.isArray(data.data)) ids = data.data.map(m => m && m.id).filter(Boolean);
        else if (Array.isArray(data.models)) ids = data.models
          .filter(m => m && m.name && (!m.supportedGenerationMethods || m.supportedGenerationMethods.indexOf('generateContent') !== -1))
          .map(m => String(m.name).replace(/^models\//, ''));
        return out(200, { ok: true, checked: true, pick: pickModel(provider, ids, body.tier) });
      }
      if (action === 'transcribe') return await transcribe(body, provider, model, apiKey, ctrl.signal);
      return await chat(body, provider, model, apiKey, ctrl.signal);
    } catch (e) {
      if (e && e.name === 'AbortError') return out(200, { ok: false, code: 'timeout', error: nm + ': timed out after 55s' });
      if (isBadKey(e)) return out(200, { ok: false, code: 'bad_key', error: 'API key incorrect — ' + nm + ' rejected this key. (' + String(e.message).slice(0, 140) + ')' });
      if (action !== 'verify' && e && (e.status === 404 || MODEL_RE.test(String(e.message || '')))) {
        return out(200, { ok: false, code: 'model', error: nm + ': the model “' + model + '” isn’t available for this key. (' + String(e.message).slice(0, 140) + ')' });
      }
      if (e && e.status === 429) return out(200, { ok: false, code: 'rate', error: nm + ': rate limit or quota exceeded — ' + String(e.message).slice(0, 200) });
      if (e && !e.status && e instanceof TypeError) {
        return out(200, { ok: false, code: 'network', error: IN_BROWSER
          ? 'Couldn’t reach ' + nm + ' straight from the browser (it may block browser calls). Deploy the project (e.g. Vercel) so requests go through /api.'
          : 'Couldn’t reach ' + nm + ' (network error).' });
      }
      return out(200, { ok: false, error: (e && e.message) || 'Request failed' });
    } finally {
      clearTimeout(timer);
    }
  }

  return { handle, keyCheck, keyKnown, pickModel };
});
