# Kalpa Hinglish Lab

A Hinglish speech test and order-update demo using `kalpa-tts-1`. Includes a TypeScript client, listening reports, and a static viewer with 84 date-test recordings.

## Setup

Requires Node 20.19+, 22.12+, or 24+.

```sh
npm install
cp .env.example .env
```

Add your `KALPA_API_KEY` to `.env`. Keep this file private. Live synthesis uses your API allowance.

## Order demo

```sh
npm run demo
```

Open http://127.0.0.1:3000. Choose a mock order and voice, or edit the text. The API key stays on the server.

## Date listening viewer

The prebuilt viewer includes **28 sentences × 3 runs**. No API key is needed.

```sh
python3 -m http.server 4173 --bind 127.0.0.1 --directory viewer/public
```

Open http://127.0.0.1:4173. Select a sentence, use the arrow keys, or play all three runs in sequence.

To rebuild from local `out-dates/` results, run `npm run build:viewer`. For Vercel, use `viewer/` as the project root; its configuration serves `public/` without a remote build.

## Run a study

```sh
# Original 30 sentences
npm run stress
npm run report

# Date test: 28 sentences, three recordings each
npm run stress -- --input test-dates.json --repeat 3 --out out-dates
npm run report -- --input out-dates/results.json
```

`--input` chooses the sentence file, `--repeat` controls runs per sentence, and `--out` selects a separate output folder. Existing recordings/results are never overwritten. Use `--voice "Kiara (hindi)"` to change voices or `--http` for an HTTP comparison.

Each run saves its own WAV and timings. Reports provide Good / Partly wrong / Wrong ratings, plain notes, and JSON export. Pass rates count rated clips only. Generated `out/` and `out-*/` folders are kept out of Git; the prebuilt viewer is included.

**TTFA** is the time from sending the flush to receiving first audio at the measurement machine. It includes network time and excludes connection setup and browser playback buffering. The report shows median and nearest-rank p95 over successful clips. Pronunciation is rated by a human, not an automated score.

## Checks

```sh
npm run build
npm test
```

Tests use mocks and local servers, not a real API key. This is a small listening study, not a latency or quality guarantee.

## Findings

To fill in after listening: strong examples, failures, and reproducible integration issues.
