# Find My Music

Point your phone camera at a CD or vinyl record (or pick a photo) and open the album on Spotify or Apple Music.

A static site with no build step, served by GitHub Pages.

## How it identifies an album

1. **Barcode**: if one is in the photo it is read on the device and looked up in MusicBrainz and Deezer.
2. **Picture recognition** (the main route): the photo is sent to a vision model that recognises the cover itself, with or without text. Google Gemini is the free option (a key from aistudio.google.com/apikey, no card, daily allowance); Anthropic's Claude Haiku is a paid alternative. The app asks for a key on first open; keys stay in your browser's local storage and photos go only to the chosen service.
3. **Cover text** (fallback, no key needed): a small text reader (PP-OCRv5 mobile, about 21 MB, bundled with the site and run in the browser) reads the lettering on the cover. It is also used when the vision service cannot be reached, has run out of allowance, or does not recognise the cover.
4. **Matching**: the artist and title (or the text read) are searched in Deezer's catalogue (and MusicBrainz when it answers). When an artist's name is recognised, all of that artist's albums are considered too. A confident match is shown as the answer; otherwise the closest few are listed to tap.

The Apple Music button opens the album itself when Apple's search finds it. The Spotify button opens the album itself when MusicBrainz knows its Spotify address, or when Spotify is connected in Settings (create an app at developer.spotify.com/dashboard, add the site address as its redirect URI, paste the client ID); otherwise it opens a Spotify album search.

## Accuracy

Measured on 96 covers across genres and decades, each turned into a simulated shelf photo (tilted, slightly blurred, dimmed), plus three real phone photos:

| | Text reader | Claude Haiku |
|---|---|---|
| Right first time | 57 of 96 | 92 of 96 |
| Covers with no readable text (16) | 0 | 14 |

Gemini's accuracy has not been measured. The Haiku figure comes from showing the same photos to the model outside the app; the app's own request path was tested only against a stand-in for Anthropic's service. The covers are well-known albums, so obscure releases will do worse.

## Third-party code and models

- `vendor/paddleocr.mjs`: paddleocr.js, MIT licence.
- `vendor/ort/`: ONNX Runtime Web, MIT licence.
- `vendor/zxing.min.js`: ZXing library, Apache-2.0 licence.
- `models/`: PP-OCRv5 mobile detection and recognition models from PaddleOCR, Apache-2.0 licence.

## Hosting

Every push runs `.github/workflows/pages.yml`, which publishes the site to GitHub Pages. If the first run fails at "Configure Pages", set **Settings → Pages → Source** to **GitHub Actions** once and re-run it.

## Running locally

```
python3 -m http.server 8000
```

Camera access needs `https` or `localhost`.
