# FedWatch v2

A small, dependency-free web dashboard that estimates FOMC rate-move
probabilities from 30-day federal funds futures (CME FedWatch style) and
shows a short-term US 10-year yield bias. Vanilla HTML/CSS/JS, no build step.

This is v2 of [meJubair/FedWatch](https://github.com/meJubair/FedWatch),
kept as a separate repository so the original stays untouched.

## What it does

- **Auto-selects the next FOMC decision** from a built-in schedule and
  generates the matching ZQ contract code (e.g. 27 Jan 2027 -> `ZQF7`).
  The meeting date stays editable for modelling other meetings.
  The 2027 dates follow the Federal Reserve's revised tentative schedule
  announced 12 Nov 2026 — note that 26-27 Oct 2027 is a monetary-policy
  strategy meeting with **no rate decision**, so it is excluded, and the
  final 2027 decision is 17 Nov 2027.
- **Probabilities as percentages with bars** (cut / hold / +25 bps / +50 bps),
  plus a sum check that they add to 100%.
- **Visible input validation** for EFFR, ZQ price and meeting date instead
  of silently doing nothing on bad input.
- **Inputs persist in `localStorage`** and are restored on load; a saved
  meeting date in the past is replaced by the next scheduled decision.
- **BCH/BTC plain-English card** at the top, below the header:
  "Bad / Mixed / Good for crypto right now — money is moving to/from the US dollar and safe bonds", with a one-sentence reason
  (hawkish/dovish kept as the secondary trader term), from the FedWatch
  probabilities plus US10Y level and futures-spot spread (score and
  thresholds below), updating live with feeds and manual inputs.
- **US10Y spot vs futures** direction/bias, with a guard for `^TNX` being
  quoted at 10x the yield (49.49 -> 4.949%).
- Live data sync on load, on the button, and hourly while the tab is visible.
  Every field can also be typed manually if a feed is down.

## Calculation method (CME single-meeting approximation)

For the meeting month, the ZQ futures price implies the average EFFR for
that month: `implied average = 100 - ZQ price`. Assuming EFFR stays at
today's level until the meeting and then steps to a new level:

```
implied post-meeting rate =
  (implied average x days in month - EFFR x days before meeting)
  / days from meeting to month end
implied move (bps) = (implied post-meeting rate - EFFR) x 100
```

The implied move is split linearly between adjacent 25 bps outcomes:
e.g. +12.5 bps priced means 50% hold / 50% hike 25 bps; +37.5 bps means
50% hike 25 / 50% hike 50. Moves beyond +/-50 bps are capped at the edge
outcome, with the full implied move still shown in the notes line.

## BCH/BTC macro bias score

Transparent score from **-100 (dovish)** to **+100 (hawkish)**:

- **FedWatch expected move** (cut -25 bps, hold 0, hike +25/+50 bps,
  weighted by probability): a fully priced 25 bps move contributes
  **+/-60** points, scaled linearly and capped.
- **US10Y level**: >=5.00% **+20**, 4.75-5.00% **+10**, 4.50-4.75% **0**,
  4.25-4.50% **-10**, below 4.25% **-20**.
- **US10Y futures-spot spread**: **0** inside the hold threshold,
  otherwise scaled to **+/-20** at +/-5 bps.

Verdict shown in plain English: **score >= +30 "Bad for crypto right
now — money is moving to the US dollar and safe bonds, away from
crypto"** (hawkish, a headwind), **score <= -30 "Good for crypto right
now — money is moving from the US dollar and safe bonds into crypto"**
(dovish, a tailwind), otherwise **"Mixed for crypto right now — no
clear money move either way"**.
Example: hike 49.6% / hold 50.4% (expected +12.4 bps = +29.8 points)
with US10Y at 4.883% (+10) and a -0.7 bps spread (0) scores about
**+40, a little bad**. This is macro context only, not a trading signal;
it ignores positioning, liquidity, ETF flows and price structure.

## Data sources

- **EFFR**: New York Fed Markets Data API
  (`markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json`).
- **ZQ contract, ^TNX, 10Y=F**: Yahoo Finance chart API, fetched through a
  personal Cloudflare Worker proxy first, then public CORS relays as
  fallbacks. Short codes are converted to Yahoo tickers using the meeting
  year (`ZQF7` for Jan 2027 -> `ZQF27.CBT`).
- **FOMC dates**: Federal Reserve meeting calendar / 12 Nov 2026 revised
  2027 schedule press release.

## Run it

Open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 8000
# then visit http://localhost:8000
```

Run the logic sanity tests (Node, no dependencies):

```sh
node test.js
```

## Limitations

- **Single-meeting approximation**: only the meeting month's contract is
  used. It ignores moves priced for later meetings, EFFR drift within the
  month, and the difference between EFFR and the target range midpoint.
  Official CME FedWatch uses the full futures strip and is more precise.
- **Feed reliability**: Yahoo Finance has no official free API here; quotes
  come via a personal Worker and third-party CORS relays, any of which can
  break, rate-limit or return stale prices. The status line shows which
  feeds succeeded; manual entry always works.
- **Schedule is tentative**: FOMC dates are confirmed only at the preceding
  meeting, and the built-in list ends Jan 2028 — update
  `FOMC_DECISION_DATES` in `app.js` as new schedules are published.
- **Not financial advice.** Probabilities are market-implied estimates from
  a simplified model, not a forecast or a trading signal.
