# Find My Music

Point your phone camera at a CD or vinyl record (or pick a photo) and open the album on Spotify or Apple Music.

A static site with no build step, served by GitHub Pages.

## How it identifies an album

1. **Barcode**: if one is in the photo it is read on the device and looked up in MusicBrainz and Deezer. This is the surest route, and the one to use for covers with no text on the front.
2. **Cover text**: a small text reader (PP-OCRv5 mobile, about 21 MB, bundled with the site and run in the browser) reads the lettering on the cover. Nothing is uploaded.
3. **Matching**: the text is searched in Deezer's catalogue (and MusicBrainz when it answers). When an artist's name is recognised, all of that artist's albums are considered too. Each candidate is scored on how well its artist and title explain the text that was read, allowing for misread letters. A confident match is shown as the answer; otherwise the closest few are listed to tap.
4. **Cover recognition** (optional): with a Claude API key saved in Settings, the photo is sent to Anthropic's Claude instead of the text reader, which also recognises covers with no text. The key stays in your browser's local storage.

The Apple Music button opens the album itself when Apple's search finds it. The Spotify button opens the album itself when MusicBrainz knows its Spotify address, or when Spotify is connected in Settings (create an app at developer.spotify.com/dashboard, add the site address as its redirect URI, paste the client ID); otherwise it opens a Spotify album search.

## Accuracy

Measured on 96 covers across genres and decades, each turned into a simulated shelf photo (tilted, slightly blurred, dimmed), plus three real phone photos:

- 57 identified correctly as the first answer, 63 with the right album in the list offered.
- 16 covers have no readable text on the front (Abbey Road, Unknown Pleasures and the like); these need the barcode or the Claude option.
- When the app says "Found it", it was right 49 times out of 51.

Hand-drawn and heavily stylised lettering is the main cause of the remaining misses.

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
