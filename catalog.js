// Album lookups against three free catalogues:
// Deezer (finds the album, forgiving of misread words), Apple (the Apple Music address)
// and MusicBrainz (barcodes, and the Spotify address of many albums; often busy).
// Every function takes `getJson(url)` so the app and the tests can supply their own network code.

import { albumKey, fuzzyQuery, nameCoverage, plainTitle, searchPhrases } from './match.js';

const ITUNES = 'https://itunes.apple.com/search?media=music&entity=album';
const MUSICBRAINZ = 'https://musicbrainz.org/ws/2';
const DEEZER = 'https://api.deezer.com';

function fromItunes(a) {
  const single = /\s-\s(single|ep)$/i.exec(a.collectionName || '');
  return {
    artist: a.artistName,
    title: a.collectionName,
    year: (a.releaseDate || '').slice(0, 4),
    type: single ? single[1].toUpperCase() : 'Album',
    image: (a.artworkUrl100 || '').replace('100x100', '300x300'),
    appleUrl: a.collectionViewUrl,
  };
}

export async function searchItunes(getJson, phrase, country, limit = 25) {
  const url = `${ITUNES}&limit=${limit}&country=${country}&term=${encodeURIComponent(phrase)}`;
  const data = await getJson(url);
  return (data.results || []).filter((a) => a.collectionName && a.artistName).map((a, rank) => ({ ...fromItunes(a), rank }));
}

export async function searchDeezer(getJson, phrase, limit = 15) {
  const data = await getJson(`${DEEZER}/search/album?limit=${limit}&q=${encodeURIComponent(phrase)}`);
  return (data.data || []).filter((a) => a.title && a.artist?.name).map((a, rank) => ({
    rank,
    artistId: a.artist.id,
    artist: a.artist.name,
    title: a.title,
    type: a.record_type === 'album' ? 'Album' : (a.record_type || '').toUpperCase(),
    image: a.cover_medium || '',
  }));
}

// Artists whose name resembles a phrase, with how many followers each has.
export async function searchArtists(getJson, phrase, limit = 5) {
  const data = await getJson(`${DEEZER}/search/artist?limit=${limit}&q=${encodeURIComponent(phrase)}`);
  return (data.data || []).filter((a) => a.name).map((a) => ({ id: a.id, name: a.name, fans: a.nb_fan || 0 }));
}

// Everything an artist has released: lets a misread title be matched once the artist is known.
export async function artistAlbums(getJson, artist) {
  const data = await getJson(`${DEEZER}/artist/${artist.id}/albums?limit=100`);
  return (data.data || []).filter((a) => a.title).map((a) => ({
    rank: 10,
    artistId: artist.id,
    artist: artist.name,
    artistFans: artist.fans,
    fans: a.fans || 0,
    title: a.title,
    year: (a.release_date || '').slice(0, 4),
    type: a.record_type === 'album' ? 'Album' : (a.record_type || '').toUpperCase(),
    image: a.cover_medium || '',
  }));
}

function fromMusicBrainz(group) {
  return {
    artist: (group['artist-credit'] || []).map((c) => c.name + (c.joinphrase || '')).join(''),
    title: group.title,
    year: (group['first-release-date'] || '').slice(0, 4),
    type: group['primary-type'] || '',
    groupId: group.id,
    image: `https://coverartarchive.org/release-group/${group.id}/front-250`,
  };
}

export async function searchMusicBrainz(getJson, query, limit = 25) {
  if (!query) return [];
  const url = `${MUSICBRAINZ}/release-group/?fmt=json&limit=${limit}&query=${encodeURIComponent(query)}`;
  const data = await getJson(url);
  return (data['release-groups'] || []).map((group, rank) => ({ ...fromMusicBrainz(group), rank }));
}

const within = (ms, promise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve([]), ms))]);

// Every album that could be the one on the cover. Deezer does most of the work; MusicBrainz adds
// albums Deezer lacks when it answers in time. A catalogue that fails is skipped.
// (Apple's search is not used here: it allows only about 20 requests a minute.)
export async function findCandidates(getJson, lines) {
  const settle = async (searches) => (await Promise.allSettled(searches))
    .flatMap((s) => (s.status === 'fulfilled' ? s.value : []));
  const phrases = searchPhrases(lines);
  const [found, artistsFound] = await Promise.all([
    settle([
      ...phrases.map((phrase) => searchDeezer(getJson, phrase)),
      within(2500, searchMusicBrainz(getJson, fuzzyQuery(lines))),
    ]),
    settle(phrases.slice(1).map((phrase) => searchArtists(getJson, phrase))),
  ]);

  // When an artist's name is clearly on the cover, bring in all their albums: the title may
  // have been misread too badly for a search to find it, or not be printed at all.
  const artists = new Map();
  for (const album of found) {
    if (album.artistId && !artists.has(album.artistId)) artists.set(album.artistId, { id: album.artistId, name: album.artist, fans: 0 });
  }
  for (const artist of artistsFound) artists.set(artist.id, artist);
  const named = [...artists.values()]
    .map((a) => ({ ...a, share: nameCoverage(a.name, lines) }))
    .filter((a) => a.share >= 0.8)
    .sort((a, b) => (b.share + Math.log10(1 + b.fans) / 60) - (a.share + Math.log10(1 + a.fans) / 60))
    .slice(0, 3);
  const more = await settle(named.map((a) => artistAlbums(getJson, a)));
  for (const album of found) album.artistFans = artists.get(album.artistId)?.fans || 0;
  return [...found, ...more];
}

// The album a barcode belongs to: MusicBrainz knows most physical pressings, Deezer some more.
export async function lookupBarcode(getJson, barcode) {
  const variants = [barcode];
  if (barcode.length === 12) variants.push(`0${barcode}`);
  if (barcode.length === 13 && barcode[0] === '0') variants.push(barcode.slice(1));
  try {
    const query = `barcode:(${variants.join(' OR ')})`;
    const data = await getJson(`${MUSICBRAINZ}/release/?fmt=json&limit=1&query=${encodeURIComponent(query)}`);
    const release = data.releases?.[0];
    if (release) {
      const groupId = release['release-group']?.id;
      return {
        artist: (release['artist-credit'] || []).map((c) => c.name + (c.joinphrase || '')).join(''),
        title: release.title,
        year: (release.date || '').slice(0, 4),
        type: release['release-group']?.['primary-type'] || '',
        groupId,
        image: groupId ? `https://coverartarchive.org/release-group/${groupId}/front-250` : '',
      };
    }
  } catch { /* busy: try Deezer */ }
  for (const code of variants) {
    const album = await getJson(`${DEEZER}/album/upc:${code}?`).catch(() => null);
    if (album?.title && album.artist?.name) {
      return {
        artist: album.artist.name,
        title: album.title,
        year: (album.release_date || '').slice(0, 4),
        type: album.record_type === 'album' ? 'Album' : '',
        image: album.cover_medium || '',
      };
    }
  }
  return null;
}

// Exact album addresses on Spotify and Apple Music, as recorded in MusicBrainz for any pressing.
export async function streamingLinks(getJson, album) {
  let groupId = album.groupId;
  if (!groupId) {
    const q = `artist:"${album.artist.replace(/"/g, '')}" AND releasegroup:"${plainTitle(album.title).replace(/"/g, '')}"`;
    const groups = await searchMusicBrainz(getJson, q, 5);
    groupId = groups.find((g) => albumKey(g.artist, g.title) === albumKey(album.artist, album.title))?.groupId;
    if (!groupId) return {};
  }
  const data = await getJson(`${MUSICBRAINZ}/release?fmt=json&limit=100&release-group=${groupId}&inc=url-rels`);
  const urls = (data.releases || []).flatMap((r) => (r.relations || []).map((rel) => rel.url?.resource || ''));
  return {
    groupId,
    spotifyUrl: urls.find((u) => u.startsWith('https://open.spotify.com/album/')),
    appleUrl: urls.find((u) => u.startsWith('https://music.apple.com/') && u.includes('/album/')),
  };
}

// The Apple Music address for an album found elsewhere.
export async function appleLink(getJson, album, country) {
  const found = await searchItunes(getJson, `${album.artist} ${plainTitle(album.title)}`, country, 10);
  return found.find((a) => albumKey(a.artist, a.title) === albumKey(album.artist, album.title));
}
