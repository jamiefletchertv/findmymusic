// Turns the text read off a cover into the album it most likely is.
// Pure logic, no browser APIs, so the same code runs in the app and in the accuracy tests.

const MINOR_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for', 'is', 'at', 'by', 'from']);

export function normalise(text) {
  return String(text)
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`.]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Words of a normalised string. Runs of single letters ("C L A S S I C S") become one word.
export function tokens(text) {
  const out = [];
  let run = '';
  for (const word of normalise(text).replace(/(\p{L})(?=\p{N})|(\p{N})(?=\p{L})/gu, '$1$2 ').split(' ')) {
    if (word.length === 1 && /\p{L}/u.test(word)) {
      run += word;
      continue;
    }
    if (run) out.push(run);
    run = '';
    if (word) out.push(word);
  }
  if (run) out.push(run);
  return out;
}

// Album names without edition notes: "Dummy (Deluxe Edition)", "Play - EP", "Rumours [2004 Remaster]".
export function plainTitle(title) {
  return String(title)
    .replace(/\s*[([][^)\]]*(edition|remaster|deluxe|version|anniversary|expanded|bonus|reissue|mono|stereo|explicit|clean)[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+(ep|single)$/i, '')
    .trim() || String(title);
}

export function albumKey(artist, title) {
  const a = normalise(artist).replace(/^the /, '').replace(/ /g, '');
  const t = normalise(plainTitle(title)).replace(/^the /, '').replace(/ /g, '');
  return `${a}|${t}`;
}

// Letter shapes a text reader commonly confuses, folded to one form on both sides before comparing.
const fold = (word) => word.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/[0c]/g, 'o').replace(/[1i]/g, 'l');

const isMinor = (word) => MINOR_WORDS.has(word);

// Lines worth matching on: confident, containing a real word, weighted by how prominent they are.
export function usefulLines(lines) {
  const kept = lines
    .map((l, order) => ({ text: l.text.trim(), height: l.height || 1, confidence: l.confidence ?? 1, order }))
    .filter((l) => l.confidence >= 0.5 && /\p{L}{2,}|\p{N}{2,}/u.test(l.text));
  const tallest = Math.max(1, ...kept.map((l) => l.height));
  return kept
    .map((l) => ({ ...l, weight: (l.height / tallest) * l.confidence }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 8);
}

// Everything read, in reading order, as one run of letters with no spaces, so that words the
// reader ran together ("FLEETWOODMAC") or split apart still match. Each letter remembers its word.
function readText(lines) {
  const words = [];
  let text = '';
  const wordAt = [];
  for (const line of [...lines].sort((a, b) => a.order - b.order)) {
    for (const raw of tokens(line.text)) {
      const word = fold(raw);
      words.push({ length: word.length, weight: line.weight * (isMinor(raw) ? 0.25 : 1) });
      for (let i = 0; i < word.length; i++) wordAt.push(words.length - 1);
      text += word;
    }
  }
  const starts = new Set();
  const ends = new Set();
  wordAt.forEach((w, i) => {
    if (i === 0 || wordAt[i - 1] !== w) starts.add(i);
    if (i === wordAt.length - 1 || wordAt[i + 1] !== w) ends.add(i);
  });
  return { words, text, wordAt, starts, ends };
}

// Best place where `needle` occurs in `hay`, allowing a few wrong letters. Letters already
// claimed (`used`) cannot be matched again. Returns { similarity, start, end } or null.
function locate(needle, read, used) {
  const n = needle.length;
  const hay = read.text;
  if (n < 2 || !hay.length) return null;
  const exactOnly = n < 5; // short names ("AM", "21", "Blur") must match exactly, as whole words
  const allowed = exactOnly ? 0 : Math.floor(n * 0.3);

  let prev = new Array(hay.length + 1).fill(0);
  let prevStart = Array.from({ length: hay.length + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const row = [i];
    const rowStart = [0];
    for (let j = 1; j <= hay.length; j++) {
      const same = needle[i - 1] === hay[j - 1] && !used[j - 1];
      const diagonal = prev[j - 1] + (same ? 0 : 1);
      const up = prev[j] + 1;
      const left = row[j - 1] + 1;
      const best = Math.min(diagonal, up, left);
      row[j] = best;
      rowStart[j] = best === diagonal ? prevStart[j - 1] : best === up ? prevStart[j] : rowStart[j - 1];
    }
    prev = row;
    prevStart = rowStart;
  }

  let found = null;
  for (let j = 1; j <= hay.length; j++) {
    if (prev[j] > allowed) continue;
    const start = prevStart[j];
    const end = j - 1;
    if (exactOnly && !(read.starts.has(start) && read.ends.has(end))) continue;
    if (!found || prev[j] < found.distance) found = { distance: prev[j], start, end };
  }
  if (!found) return null;
  return { similarity: 1 - found.distance / n, start: found.start, end: found.end };
}

function claim(found, used) {
  for (let i = found.start; i <= found.end; i++) used[i] = true;
}

// Share of a name found in the text read: 0 to 1. Tries the name whole, then word by word.
function coverage(name, read, used) {
  const words = tokens(name).map(fold);
  if (!words.length) return 0;
  const whole = locate(words.filter((w, i) => !(i === 0 && (w === 'the' || w === 'a'))).join(''), read, used);
  if (whole && whole.similarity >= 0.8) {
    claim(whole, used);
    return whole.similarity;
  }
  let found = 0;
  let total = 0;
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    const weight = isMinor(word) ? 0.25 : 1;
    total += weight;
    const hit = locate(word, read, used);
    if (!hit) continue;
    claim(hit, used);
    found += weight * hit.similarity;
  }
  return found / total;
}

function explainedShare(read, used) {
  const usedPerWord = read.words.map(() => 0);
  used.forEach((isUsed, i) => { if (isUsed) usedPerWord[read.wordAt[i]]++; });
  const total = read.words.reduce((sum, w) => sum + w.weight, 0) || 1;
  return read.words.reduce((sum, w, i) => sum + w.weight * (usedPerWord[i] / w.length), 0) / total;
}

// How much of one name (an artist, say) appears in the text read: 0 to 1.
export function nameCoverage(name, lines) {
  const read = readText(lines);
  return coverage(name, read, new Array(read.text.length).fill(false));
}

// Scores one album against the text read: 0 (nothing in common) to about 1 (artist and title both there).
export function scoreAlbum(album, lines, read = readText(lines)) {
  const title = plainTitle(album.title);
  const selfTitled = albumKey(album.artist, '') === albumKey(title, '');

  let best = { score: 0, artist: 0, title: 0, explained: 0 };
  // The title can contain the artist's name or the reverse, so try claiming each first.
  for (const artistFirst of [true, false]) {
    const used = new Array(read.text.length).fill(false);
    let artist;
    let titleScore;
    if (selfTitled) {
      artist = coverage(album.artist, read, used);
      titleScore = artist;
    } else if (artistFirst) {
      artist = coverage(album.artist, read, used);
      titleScore = coverage(title, read, used);
    } else {
      titleScore = coverage(title, read, used);
      artist = coverage(album.artist, read, used);
    }
    const explained = explainedShare(read, used);

    // Best case: artist and title are both on the cover, and together account for most of the text.
    const both = selfTitled ? 0 : artist * titleScore * (0.45 + 0.55 * explained);
    let score = both;
    // Half a match (one name only, or the other was misread) is worth offering, never certain.
    const titleLetters = normalise(title).replace(/ /g, '').length;
    if (selfTitled) score = 0.55 * artist * (0.5 + 0.5 * explained) * (artist >= 0.8 ? 1 : 0.5);
    else score = Math.max(score, 0.4 * titleScore * (titleLetters >= 6 ? 1 : 0.5) * (titleScore >= 0.8 ? 1 : 0.5));
    score = Math.max(score, 0.3 * artist * (artist >= 0.8 ? 1 : 0.5));
    if (score > best.score) best = { score, artist, title: titleScore, explained, half: score > both };
    if (selfTitled) break;
  }

  if (best.score > 0) {
    if (album.type === 'Album') best.score += 0.02;
    best.score += 0.02 / (1 + (album.rank || 0)); // catalogues list the best-known albums first
    // Between equal matches the well-known artist and album is the likelier one to be on a shelf.
    best.score += 0.06 * Math.min(1, Math.log10(1 + (album.artistFans || 0)) / 6);
    best.score += 0.04 * Math.min(1, Math.log10(1 + (album.fans || 0)) / 5);
  }
  return best;
}

// Ranks albums from any source, merging the same album found twice and keeping every link found for it.
export function rankAlbums(albums, lines) {
  const merged = new Map();
  for (const album of albums) {
    const key = albumKey(album.artist, album.title);
    const seen = merged.get(key);
    if (!seen) {
      merged.set(key, { ...album });
      continue;
    }
    for (const field of ['appleUrl', 'spotifyUrl', 'image', 'year', 'groupId', 'type']) seen[field] ||= album[field];
    seen.rank = Math.min(seen.rank ?? 99, album.rank ?? 99);
    for (const field of ['fans', 'artistFans']) seen[field] = Math.max(seen[field] || 0, album[field] || 0);
    if (album.title.length < seen.title.length) seen.title = album.title; // prefer the plain edition's name
  }
  const read = readText(lines);
  return [...merged.values()]
    .map((album) => ({ ...album, match: scoreAlbum(album, lines, read) }))
    .sort((a, b) => b.match.score - a.match.score);
}

// "sure": show it as the answer. "likely": show it first but offer the others. "unsure": ask.
export function verdict(ranked) {
  const [best, second] = ranked;
  if (!best || best.match.score < 0.3) return 'unsure';
  const lead = best.match.score - (second?.match.score || 0);
  if (best.match.score >= 0.62 && lead >= 0.08 && !best.match.half) return 'sure';
  return best.match.score >= 0.45 ? 'likely' : 'unsure';
}

// Search phrases to try: the prominent lines together, then each alone (one may be the artist,
// one the title, and one misread).
export function searchPhrases(lines) {
  const phrase = (l) => tokens(l.text).join(' ');
  const top = lines.slice(0, 3).map(phrase).filter(Boolean);
  const asRead = [...lines.slice(0, 3)].sort((a, b) => a.order - b.order).map(phrase).join(' ');
  const phrases = [top.slice(0, 2).join(' '), asRead, ...top];
  return [...new Set(phrases.filter(Boolean))].slice(0, 5);
}

// One fuzzy query for MusicBrainz: some word of the text in the artist, some word in the title.
export function fuzzyQuery(lines) {
  const words = [...new Set(lines.flatMap((l) => tokens(l.text)))].filter((w) => w.length >= 2).slice(0, 14);
  if (!words.length) return '';
  const terms = words.map((w) => (w.length >= 4 ? `${w}~` : w)).join(' ');
  return `artist:(${terms}) AND releasegroup:(${terms})`;
}
