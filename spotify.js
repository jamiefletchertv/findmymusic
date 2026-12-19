// Optional Spotify sign-in (PKCE, no secret), used to search Spotify's own catalogue for exact album links.

const ACCOUNTS = 'https://accounts.spotify.com';

const store = {
  get(key) { try { return localStorage.getItem(key) || ''; } catch { return ''; } },
  set(key, value) {
    try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch { /* private mode */ }
  },
};

export const redirectUri = () => location.origin + location.pathname;
export const clientId = () => store.get('spotifyClientId');
export const isConnected = () => Boolean(store.get('spotifyToken'));
export const disconnect = () => store.set('spotifyToken', '');

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Sends the browser to Spotify to sign in; Spotify sends it back here with a code.
export async function connect(id) {
  store.set('spotifyClientId', id);
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)));
  const state = base64Url(crypto.getRandomValues(new Uint8Array(12)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  store.set('spotifyVerifier', verifier);
  store.set('spotifyState', state);
  location.assign(`${ACCOUNTS}/authorize?${new URLSearchParams({
    client_id: id,
    response_type: 'code',
    redirect_uri: redirectUri(),
    code_challenge_method: 'S256',
    code_challenge: base64Url(new Uint8Array(digest)),
    state,
  })}`);
}

async function tokenRequest(fields) {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), ...fields }),
  });
  if (!res.ok) throw new Error('Spotify sign-in failed');
  const body = await res.json();
  const previous = JSON.parse(store.get('spotifyToken') || '{}');
  store.set('spotifyToken', JSON.stringify({
    access: body.access_token,
    refresh: body.refresh_token || previous.refresh,
    expires: Date.now() + body.expires_in * 1000,
  }));
  return body.access_token;
}

// Call on page load. Returns 'connected' or 'failed' when Spotify has just sent the browser back, else null.
export async function finishLogin() {
  const params = new URLSearchParams(location.search);
  if (!params.has('code') && !params.has('error')) return null;
  history.replaceState(null, '', redirectUri());
  const verifier = store.get('spotifyVerifier');
  const stateOk = params.get('state') === store.get('spotifyState');
  store.set('spotifyVerifier', '');
  store.set('spotifyState', '');
  try {
    if (!params.has('code') || !stateOk || !verifier) throw new Error('cancelled');
    await tokenRequest({
      grant_type: 'authorization_code',
      code: params.get('code'),
      redirect_uri: redirectUri(),
      code_verifier: verifier,
    });
    return 'connected';
  } catch {
    return 'failed';
  }
}

async function accessToken() {
  const token = JSON.parse(store.get('spotifyToken') || 'null');
  if (!token) return null;
  if (Date.now() < token.expires - 60000) return token.access;
  try {
    return await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh });
  } catch {
    disconnect();
    return null;
  }
}

// Albums from Spotify's catalogue, each with its exact address. Empty when not signed in.
export async function searchSpotify(query, market) {
  try {
    const token = await accessToken();
    if (!token) return [];
    const res = await fetch(`https://api.spotify.com/v1/search?${new URLSearchParams({
      q: query, type: 'album', limit: 10, market,
    })}`, { headers: { authorization: `Bearer ${token}` } });
    if (res.status === 401) disconnect();
    if (!res.ok) return [];
    return ((await res.json()).albums?.items || []).filter(Boolean).map((a) => ({
      artist: (a.artists || []).map((x) => x.name).join(', '),
      title: a.name,
      year: (a.release_date || '').slice(0, 4),
      type: a.album_type === 'album' ? 'Album' : (a.album_type || '').toUpperCase(),
      image: a.images?.[1]?.url || a.images?.[0]?.url || '',
      spotifyUrl: a.external_urls?.spotify,
    }));
  } catch {
    return [];
  }
}
