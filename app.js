import { plainTitle, rankAlbums, usefulLines, verdict } from './match.js';
import { appleLink, findCandidates, lookupBarcode, streamingLinks } from './catalog.js';
import * as spotify from './spotify.js';

const VERSION = 8;
const CLAUDE_MODEL = 'claude-haiku-5-5';
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_MODEL = 'gemini-flash-latest';
const COVER_PROMPT = 'This photo shows a music release: a CD, vinyl record or cassette. It may be the front cover, '
  + 'back cover, spine or disc label. Identify the release from the artwork and any visible text. '
  + 'Reply with only a JSON object, no other text: '
  + '{"artist": string, "album": string, "confidence": "high" | "medium" | "low"}. '
  + 'Use empty strings for artist and album if you cannot tell.';
const MAX_IMAGE_SIDE = 1600;

const COUNTRIES = {
  GB: 'United Kingdom', US: 'United States', IE: 'Ireland', CA: 'Canada', AU: 'Australia',
  NZ: 'New Zealand', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy', NL: 'Netherlands',
  SE: 'Sweden', NO: 'Norway', DK: 'Denmark', JP: 'Japan', BR: 'Brazil', MX: 'Mexico',
};

const $ = (id) => document.getElementById(id);
const els = {
  preview: $('preview'), hint: $('stageHint'), cameraInput: $('cameraInput'), fileInput: $('fileInput'),
  status: $('status'), form: $('searchForm'), query: $('query'), results: $('results'),
  apiKey: $('apiKey'), saveKey: $('saveKey'), keyState: $('keyState'),
  geminiKey: $('geminiKey'), saveGemini: $('saveGemini'), geminiState: $('geminiState'), country: $('country'),
  settings: $('settings'), version: $('version'),
  setup: $('setup'), setupKey: $('setupKey'), setupSave: $('setupSave'), setupSkip: $('setupSkip'), setupState: $('setupState'),
  spotifyId: $('spotifyId'), spotifyConnect: $('spotifyConnect'), spotifyDisconnect: $('spotifyDisconnect'),
  spotifyState: $('spotifyState'), redirectUri: $('redirectUri'),
};

const store = {
  get(key) { try { return localStorage.getItem(key) || ''; } catch { return ''; } },
  set(key, value) {
    try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch { /* private mode */ }
  },
};

let currentRun = 0; // the latest scan or search; older ones stop updating the page

/* ---------- small helpers ---------- */

function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle('error', isError);
}

function setBusy(busy) {
  document.body.classList.toggle('busy', busy);
}

const country = () => els.country.value || 'GB';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const scripts = {};
function loadScript(url) {
  scripts[url] ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.onload = resolve;
    s.onerror = () => { delete scripts[url]; reject(new Error(`Could not load ${url}`)); };
    document.head.append(s);
  });
  return scripts[url];
}

/* ---------- network ---------- */

function jsonp(url) {
  return new Promise((resolve, reject) => {
    const name = `__fmm${Math.random().toString(36).slice(2)}`;
    const s = document.createElement('script');
    const done = (fn, value) => {
      clearTimeout(timer);
      delete window[name];
      s.remove();
      fn(value);
    };
    const timer = setTimeout(() => done(reject, new Error('Timed out')), 8000);
    window[name] = (data) => done(resolve, data);
    s.onerror = () => done(reject, new Error('Request failed'));
    s.src = `${url}&callback=${name}`;
    document.head.append(s);
  });
}

async function fetchJson(url, timeout = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// How each catalogue is reached from a browser.
async function getJson(url) {
  const { host } = new URL(url);
  if (host === 'api.deezer.com') return jsonp(`${url}&output=jsonp`);
  if (host === 'itunes.apple.com') return fetchJson(url).catch(() => jsonp(url));
  // MusicBrainz is often busy for a moment: try a few times.
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchJson(url, 6000);
    } catch (err) {
      if (attempt === 5) throw err;
      await sleep(1500);
    }
  }
}

/* ---------- capture ---------- */

function toCanvas(source, width, height) {
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function photoChosen(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    identify(toCanvas(bitmap, bitmap.width, bitmap.height));
  } catch {
    setStatus('That file could not be read as a photo.', true);
  }
}

/* ---------- identification ---------- */

async function identify(canvas) {
  const run = ++currentRun;
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  els.preview.src = dataUrl;
  els.preview.hidden = false;
  els.hint.hidden = true;
  els.results.replaceChildren();
  setBusy(true);

  try {
    setStatus('Looking at the photo…');
    const service = recogniser();
    // Start reading the text straight away; the barcode check runs alongside it.
    const reading = service ? null : readCoverText(canvas);
    reading?.catch(() => {});

    const barcode = await readBarcode(canvas, dataUrl);
    if (barcode) {
      setStatus(`Barcode ${barcode}: looking it up…`);
      const album = await lookupBarcode(getJson, barcode).catch(() => null);
      if (run !== currentRun) return;
      if (album) {
        setStatus(`Found from barcode ${barcode}.`);
        showAlbum(album, []);
        return;
      }
    }

    let lines = [];
    let note = '';
    if (service) {
      setStatus(`Asking ${service.name} to recognise the cover…`);
      try {
        const guess = await service.ask(dataUrl.split(',')[1]);
        lines = [guess.artist, guess.album].filter(Boolean).map((text) => ({ text }));
        if (!lines.length) note = `${service.name} did not recognise this cover, so the text on it was read instead.`;
      } catch (err) {
        note = `${err.message} The text on the cover was read instead.`;
      }
      if (run !== currentRun) return;
      if (!lines.length) setStatus('Reading the text on the cover…');
    }
    // No key, or the service could not help: read the text on the cover.
    if (!lines.length) lines = await (reading || readCoverText(canvas));
    if (run !== currentRun) return;
    await findAndShow(lines, run, true);
    if (note && run === currentRun) setStatus(`${note} ${els.status.textContent}`, els.status.classList.contains('error'));
  } catch (err) {
    if (run === currentRun) setStatus(err.message || 'Something went wrong.', true);
  } finally {
    if (run === currentRun) setBusy(false);
  }
}

async function readBarcode(canvas, dataUrl) {
  if ('BarcodeDetector' in window) {
    try {
      const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
      const found = await detector.detect(canvas);
      return found[0]?.rawValue || null;
    } catch { /* fall through to the library */ }
  }
  try {
    await loadScript('vendor/zxing.min.js');
    const result = await new ZXing.BrowserMultiFormatReader().decodeFromImageUrl(dataUrl);
    const text = result.getText();
    return /^\d{8,14}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

// The picture-recognition service to use: Claude when its key is saved, else Gemini, else none.
function recogniser() {
  const claude = store.get('claudeKey');
  if (claude) return { name: 'Claude', ask: (image) => askClaude(image, claude) };
  const gemini = store.get('geminiKey');
  if (gemini) return { name: 'Gemini', ask: (image) => askGemini(image, gemini) };
  return null;
}

function parseGuess(text) {
  const match = (text || '').match(/\{[\s\S]*\}/);
  if (!match) return {};
  try { return JSON.parse(match[0]); } catch { return {}; }
}

async function geminiCall(model, base64, key) {
  return fetch(`${GEMINI}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ inline_data: { mime_type: 'image/jpeg', data: base64 } }, { text: COVER_PROMPT }] }],
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });
}

// Google renames its models often: when the usual one is gone, ask which fast image-reading model exists.
async function currentGeminiModel(key) {
  const res = await fetch(`${GEMINI}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  const models = ((await res.json().catch(() => ({}))).models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace('models/', ''))
    .filter((name) => /^gemini-.*flash/.test(name) && !/image|tts|audio|live|embedding/.test(name));
  return models.find((name) => !/lite|preview|exp/.test(name)) || models[0] || '';
}

async function askGemini(base64, key) {
  let res;
  try {
    let model = store.get('geminiModel') || GEMINI_MODEL;
    res = await geminiCall(model, base64, key);
    if (res.status === 404) {
      model = await currentGeminiModel(key);
      if (!model) throw new Error('none');
      store.set('geminiModel', model);
      res = await geminiCall(model, base64, key);
    }
  } catch {
    throw new Error('Could not reach Gemini.');
  }

  const body = await res.json().catch(() => ({}));
  const reason = body.error?.message || '';
  if (res.status === 429) throw new Error('The free Gemini allowance is used up for now.');
  if (res.status === 401 || res.status === 403 || /API key/i.test(reason)) {
    throw new Error('Gemini rejected the API key; check it in Settings.');
  }
  if (!res.ok) throw new Error(reason || `Gemini returned an error (${res.status}).`);
  const text = (body.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  return parseGuess(text);
}

async function askClaude(base64, key) {
  let res;
  try {
    res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2026-10-21',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 2000,
        output_config: { effort: 'low' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } },
            {
              type: 'text',
              text: COVER_PROMPT,
            },
          ],
        }],
      }),
    });
  } catch {
    throw new Error('Could not reach Claude.');
  }

  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('Claude rejected the API key; check it in Settings.');
  if (res.status === 429) throw new Error('Claude is rate limiting this key.');
  if (!res.ok) throw new Error(body.error?.message || `Claude returned an error (${res.status}).`);
  if (body.stop_reason === 'refusal') throw new Error('Claude declined to look at that photo.');

  return parseGuess((body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''));
}

// The on-device text reader, in a worker so the page stays responsive.
let reader;
let readId = 0;
function startReader() {
  if (reader) return reader;
  reader = new Worker(`ocr-worker.js?v=${VERSION}`, { type: 'module' });
  reader.jobs = new Map();
  reader.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      if (reader.jobs.size) setStatus(`Getting the text reader ready: ${Math.round(data.fraction * 100)}%…`);
    } else if (data.type === 'reading') {
      setStatus('Reading the cover…');
    } else if (reader.jobs.has(data.id)) {
      const job = reader.jobs.get(data.id);
      reader.jobs.delete(data.id);
      if (data.type === 'done') job.resolve(data.lines);
      else job.reject(new Error(data.message));
    }
  };
  reader.onerror = () => {
    for (const job of reader.jobs.values()) job.reject(new Error('reader stopped'));
    reader = null;
  };
  return reader;
}

// Resolves to the lines of text on the cover, each with its letter height and the reader's confidence.
async function readCoverText(canvas) {
  try {
    const worker = startReader();
    const id = ++readId;
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const lines = new Promise((resolve, reject) => worker.jobs.set(id, { resolve, reject }));
    worker.postMessage({ type: 'read', id, width: canvas.width, height: canvas.height, pixels: data.buffer }, [data.buffer]);
    return await Promise.race([
      lines,
      sleep(90000).then(() => { throw new Error('timed out'); }),
    ]);
  } catch {
    throw new Error('The text reader could not run on this device. Type the artist and album below.');
  }
}

/* ---------- matching and results ---------- */

const spotifySearchUrl = (query) => `https://open.spotify.com/search/${encodeURIComponent(query)}/albums`;
const appleSearchUrl = (query) => `https://music.apple.com/${country().toLowerCase()}/search?term=${encodeURIComponent(query)}`;

// `rawLines` is what was read off the cover (or typed). Finds the albums it could be and shows them.
async function findAndShow(rawLines, run, fromPhoto) {
  const lines = usefulLines(rawLines);
  if (!lines.length) {
    setStatus('No name could be read on that cover. Try the barcode on the back, or type the artist and album below.', true);
    return;
  }
  const text = lines.map((l) => l.text).join(' ');
  if (fromPhoto) els.query.value = text;
  setStatus(`${fromPhoto ? `Read “${text}”. ` : ''}Finding the album…`);

  const [found, fromSpotify] = await Promise.all([
    findCandidates(getJson, lines),
    spotify.searchSpotify(text.split(' ').slice(0, 8).join(' '), country()),
  ]);
  if (run !== currentRun) return;

  const all = rankAlbums([...fromSpotify, ...found], lines);
  const floor = Math.max(0.2, (all[0]?.match.score || 0) * 0.35); // drop long shots next to a strong match
  const ranked = all.filter((a) => a.match.score >= floor).slice(0, 6);
  const sureness = verdict(ranked);
  if (!ranked.length) {
    setStatus(`${fromPhoto ? `Read “${text}” but found` : 'Found'} no album to match. Fix the text below and search again.`, true);
    showSearchLinks(text);
  } else if (sureness === 'unsure') {
    setStatus(`${fromPhoto ? `Read “${text}”. ` : ''}Not sure which album this is. Tap the right one.`);
    showChoices(ranked, 'Which one is it?');
  } else {
    setStatus(sureness === 'sure' ? 'Found it.' : 'This looks like the one.');
    showAlbum(ranked[0], ranked.slice(1));
  }
}

function link(text, href, cls) {
  const a = el('a', `button ${cls}`, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

function cover(album) {
  const img = el('img');
  img.alt = '';
  img.loading = 'lazy';
  img.onerror = () => { img.removeAttribute('src'); };
  if (album.image) img.src = album.image;
  return img;
}

const describe = (album) => [album.artist, album.year].filter(Boolean).join(' · ');

// The answer: one album with its two buttons, and the runners-up underneath.
function showAlbum(album, others) {
  const name = `${album.artist} ${plainTitle(album.title)}`;
  const spotifyBtn = link('Open in Spotify', album.spotifyUrl || spotifySearchUrl(name), 'spotify');
  const appleBtn = link('Open in Apple Music', album.appleUrl || appleSearchUrl(name), 'apple');

  const body = el('div');
  body.append(el('h2', '', album.title), el('p', '', describe(album)));
  const hero = el('article', 'hero');
  const top = el('div', 'hero-top');
  top.append(cover(album), body);
  const links = el('div', 'links');
  links.append(spotifyBtn, appleBtn);
  hero.append(top, links);

  els.results.replaceChildren(hero);
  if (others.length) showChoices(others, 'Not the right one?', [album, ...others], true);
  exactLinks(album, spotifyBtn, appleBtn);
}

// A list of albums to tap. Tapping one makes it the answer.
function showChoices(albums, heading, all = albums, keep = false) {
  const list = el('div', 'choices');
  list.append(el('h3', '', heading));
  for (const album of albums) {
    const row = el('button', 'choice');
    row.type = 'button';
    const text = el('span');
    text.append(el('strong', '', album.title), el('small', '', describe(album)));
    row.append(cover(album), text);
    row.addEventListener('click', () => {
      setStatus('');
      showAlbum(album, all.filter((a) => a !== album));
      els.results.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    list.append(row);
  }
  if (keep) els.results.append(list);
  else els.results.replaceChildren(list);
}

function showSearchLinks(text) {
  const links = el('div', 'links');
  links.append(link('Search Spotify', spotifySearchUrl(text), 'spotify'), link('Search Apple Music', appleSearchUrl(text), 'apple'));
  els.results.replaceChildren(links);
}

// The buttons work at once as searches; swap in the album's exact address when a catalogue knows it.
function exactLinks(album, spotifyBtn, appleBtn) {
  if (!album.appleUrl) {
    appleLink(getJson, album, country()).then((found) => {
      if (!found) return;
      album.appleUrl = found.appleUrl;
      appleBtn.href = found.appleUrl;
    }).catch(() => {});
  }
  if (!album.spotifyUrl) {
    streamingLinks(getJson, album).then((found) => {
      if (found.spotifyUrl) {
        album.spotifyUrl = found.spotifyUrl;
        spotifyBtn.href = found.spotifyUrl;
      }
      if (found.appleUrl && !album.appleUrl) {
        album.appleUrl = found.appleUrl;
        appleBtn.href = found.appleUrl;
      }
    }).catch(() => {});
  }
}

async function typedSearch(event) {
  event.preventDefault();
  const query = els.query.value.trim();
  if (!query) return;
  const run = ++currentRun;
  els.results.replaceChildren();
  setBusy(true);
  try {
    await findAndShow([{ text: query }], run, false);
  } catch (err) {
    if (run === currentRun) setStatus(err.message || 'Something went wrong.', true);
  } finally {
    if (run === currentRun) setBusy(false);
  }
}

/* ---------- settings ---------- */

function showKeyState() {
  const key = store.get('claudeKey');
  const gemini = store.get('geminiKey');
  els.keyState.textContent = key
    ? `Key saved (ends …${key.slice(-4)}). Photos are sent to Claude to recognise the cover.`
    : 'No key saved.';
  els.geminiState.textContent = gemini
    ? `Key saved (ends …${gemini.slice(-4)}). ${key ? 'Claude is used first while its key is saved.' : 'Photos are sent to Gemini to recognise the cover.'}`
    : 'No key saved.';
  for (const [input, saved] of [[els.apiKey, key], [els.geminiKey, gemini]]) {
    input.value = '';
    input.placeholder = saved ? 'Paste a new key to replace, or leave empty and Save to remove' : 'Paste the key here';
  }
  els.setup.hidden = Boolean(key || gemini || store.get('skipKey'));
  els.hint.textContent = key || gemini
    ? 'Photograph the front cover, or the barcode on the back.'
    : 'Photograph the front cover so the artist and title are readable, or the barcode on the back.';
}

function warmReader() {
  try { startReader().postMessage({ type: 'warm' }); } catch { /* reported when a photo is read */ }
}

function showSpotifyState() {
  const connected = spotify.isConnected();
  els.spotifyId.value = spotify.clientId();
  els.spotifyState.textContent = connected
    ? 'Connected. Albums are also looked up on Spotify itself.'
    : 'Not connected.';
  els.spotifyConnect.textContent = connected ? 'Reconnect' : 'Connect';
  els.spotifyDisconnect.hidden = !connected;
  els.redirectUri.textContent = spotify.redirectUri();
}

function initCountry() {
  for (const [code, name] of Object.entries(COUNTRIES)) els.country.append(new Option(name, code));
  const guess = (navigator.language || '').split('-')[1]?.toUpperCase();
  els.country.value = store.get('country') || (COUNTRIES[guess] ? guess : 'GB');
  els.country.addEventListener('change', () => store.set('country', els.country.value));
}

/* ---------- wiring ---------- */

els.cameraInput.addEventListener('change', photoChosen);
els.fileInput.addEventListener('change', photoChosen);
els.form.addEventListener('submit', typedSearch);
els.saveKey.addEventListener('click', () => {
  store.set('claudeKey', els.apiKey.value.trim());
  showKeyState();
});
els.saveGemini.addEventListener('click', () => {
  store.set('geminiKey', els.geminiKey.value.trim());
  store.set('geminiModel', '');
  showKeyState();
});
els.setupSave.addEventListener('click', () => {
  const key = els.setupKey.value.trim();
  if (key.length < 20 || /\s/.test(key)) {
    els.setupState.textContent = 'That does not look like an API key. Copy the whole key and paste it here.';
    return;
  }
  // An Anthropic key is recognisable; anything else is taken as a Gemini key.
  store.set(key.startsWith('sk-ant-') ? 'claudeKey' : 'geminiKey', key);
  els.setupKey.value = '';
  showKeyState();
  setStatus('Picture recognition is on. Take a photo of a cover.');
});
els.setupSkip.addEventListener('click', () => {
  store.set('skipKey', '1');
  showKeyState();
  warmReader();
});
els.spotifyConnect.addEventListener('click', () => {
  const id = els.spotifyId.value.trim();
  if (id) spotify.connect(id);
  else els.spotifyState.textContent = 'Paste your Spotify client ID first.';
});
els.spotifyDisconnect.addEventListener('click', () => {
  spotify.disconnect();
  showSpotifyState();
});

els.version.textContent = `Version ${VERSION}`;
initCountry();
showKeyState();
spotify.finishLogin().then((outcome) => {
  if (outcome === 'connected') setStatus('Spotify connected.');
  if (outcome === 'failed') {
    setStatus('Spotify sign-in did not complete. Check the client ID and redirect address in Settings.', true);
    els.settings.open = true;
  }
  showSpotifyState();
});

// Fetch the text reader now when it is the chosen route, so the first photo does not wait for it.
if (!recogniser() && store.get('skipKey')) warmReader();
