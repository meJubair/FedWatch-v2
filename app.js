"use strict";

/*
 * FedWatch v2 — CME FedWatch single-meeting probabilities + US10Y bias.
 * Vanilla JS, no build step. Pure calculation helpers are exported for
 * Node tests (see test.js); DOM wiring only runs in a browser.
 */

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const CME_MONTH_CODES = ["F", "G", "H", "J", "K", "M", "N", "Q", "U", "V", "X", "Z"];
const ONE_HOUR_MS = 60 * 60 * 1000;
const WORKER_PROXY_BASE = "https://fedwatch.me-jubair.workers.dev";
const STORAGE_KEY = "fedwatch-v2-inputs";

/*
 * FOMC decision days (second day of each meeting).
 * 2027 schedule as revised by the Federal Reserve on 12 Nov 2026:
 * Jan 26-27, Mar 16-17, Apr 27-28, Jun 8-9, Jul 27-28, Sep 14-15,
 * Nov 16-17. The Oct 26-27, 2027 meeting is a monetary-policy strategy
 * meeting with no rate decision, so it is deliberately excluded.
 * Source: https://www.federalreserve.gov/newsevents/pressreleases/monetary20261112a.htm
 */
const FOMC_DECISION_DATES = [
  "2026-12-09",
  "2027-01-27",
  "2027-03-17",
  "2027-04-28",
  "2027-06-09",
  "2027-07-28",
  "2027-09-15",
  "2027-11-17",
  "2028-01-26"
];

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

function parseISODateUTC(isoStr) {
  if (typeof isoStr !== "string") return null;
  const match = isoStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  if (monthIndex < 0 || monthIndex > 11) return null;
  if (day < 1 || day > daysInMonth(year, monthIndex)) return null;
  return { year, monthIndex, day };
}

function toISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Next scheduled FOMC decision day on/after `todayISO`, or null if the built-in schedule is exhausted. */
function nextFomcDecisionDate(todayISO) {
  for (const date of FOMC_DECISION_DATES) {
    if (date >= todayISO) return date;
  }
  return null;
}

function getZQShortCodeFromDate(isoStr) {
  const dateParts = parseISODateUTC(isoStr);
  if (!dateParts) return null;
  const monthCode = CME_MONTH_CODES[dateParts.monthIndex];
  const singleDigitYear = dateParts.year % 10;
  return `ZQ${monthCode}${singleDigitYear}`;
}

/**
 * Convert a short CME code like "ZQF7" to the Yahoo ticker "ZQF27.CBT".
 * The two-digit year is resolved against the meeting year when given, so
 * "ZQF0" for a Jan 2030 meeting becomes ZQF30.CBT, not ZQF20.CBT.
 * Without a meeting date, the nearest future year ending in that digit
 * (allowing the current year) is used.
 */
function normalizeZQSymbol(raw, meetingDateISO, todayISO) {
  const clean = String(raw || "").trim().toUpperCase();
  if (!clean) return clean;
  if (clean.includes(".")) return clean;
  const match = clean.match(/^ZQ([FGHJKMNQUVXZ])(\d)$/);
  if (!match) return clean;
  const digit = Number(match[2]);
  const meeting = parseISODateUTC(meetingDateISO || "");
  let year;
  if (meeting) {
    // Year ending in `digit` closest to the meeting year.
    const base = Math.floor(meeting.year / 10) * 10 + digit;
    const candidates = [base - 10, base, base + 10];
    year = candidates.reduce((best, c) =>
      Math.abs(c - meeting.year) < Math.abs(best - meeting.year) ? c : best
    );
  } else {
    const today = parseISODateUTC(todayISO || "") || parseISODateUTC(toISODate(new Date()));
    const base = Math.floor(today.year / 10) * 10 + digit;
    year = base < today.year ? base + 10 : base;
  }
  return `ZQ${match[1]}${String(year % 100).padStart(2, "0")}.CBT`;
}

/**
 * ^TNX is quoted at 10x the yield on some Yahoo feeds (49.49 means 4.949%).
 * Normalise any implausibly large yield quote back to percent.
 */
/** Parse a numeric input: empty/blank/non-numeric is NaN (a validation error), never 0. */
function parseNumberInput(value) {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.trim() === "") return NaN;
  return Number(value);
}

function normalizeYieldQuote(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  let v = value;
  while (Math.abs(v) > 20) v /= 10;
  return v;
}

/**
 * CME FedWatch single-meeting-month methodology.
 * Returns probabilities as fractions (0-1) plus the implied rates, or
 * { error } with a human-readable validation message.
 */
function computeProbabilities(effr, zqPrice, meetingDateISO) {
  const dateParts = parseISODateUTC(meetingDateISO || "");
  if (!dateParts) return { error: "Meeting date is missing or not a real calendar date." };
  if (!Number.isFinite(effr)) return { error: "EFFR Now must be a number, e.g. 4.33." };
  if (effr <= 0 || effr > 20) return { error: "EFFR Now looks wrong: expected a NY Fed percent above 0 and at most 20." };
  if (!Number.isFinite(zqPrice)) return { error: "ZQ Price must be a number, e.g. 95.955." };
  if (zqPrice < 80 || zqPrice > 101) {
    return { error: "ZQ Price looks wrong: Fed funds futures trade near 100 minus the rate, roughly 90-100." };
  }

  const { year, monthIndex, day } = dateParts;
  const totalDays = daysInMonth(year, monthIndex);
  const daysBefore = Math.max(0, day - 1);
  const daysFromMeeting = Math.max(1, totalDays - daysBefore);

  const impliedMonthlyAvg = 100 - zqPrice;
  const impliedPostMeetingRate =
    (impliedMonthlyAvg * totalDays - effr * daysBefore) / daysFromMeeting;
  const impliedChange = impliedPostMeetingRate - effr; // percentage points, 0.25 = 25 bps

  let cut = 0;
  let hold = 0;
  let hike25 = 0;
  let hike50 = 0;

  if (impliedChange >= 0) {
    if (impliedChange <= 0.25) {
      hike25 = impliedChange / 0.25;
      hold = 1 - hike25;
    } else {
      hike50 = Math.min(1, (impliedChange - 0.25) / 0.25);
      hike25 = 1 - hike50;
    }
  } else {
    const absCut = Math.abs(impliedChange);
    if (absCut <= 0.25) {
      cut = absCut / 0.25;
      hold = 1 - cut;
    } else {
      // Single-meeting model cannot split a >25 bps cut; cap at 100% cut
      // and let the implied-move note show the full size.
      cut = 1;
    }
  }

  return {
    cut,
    hold,
    hike25,
    hike50,
    totalHike: hike25 + hike50,
    sum: cut + hold + hike25 + hike50,
    impliedMonthlyAvg,
    impliedPostMeetingRate,
    impliedChangeBps: impliedChange * 100,
    daysBefore,
    daysFromMeeting,
    totalDays,
    year,
    monthIndex,
    day
  };
}

function computeUS10Y(spotRaw, futuresRaw, thresholdRaw) {
  const spot = normalizeYieldQuote(spotRaw);
  const futures = normalizeYieldQuote(futuresRaw);
  const threshold = Math.abs(thresholdRaw);
  if (!Number.isFinite(spot) || !Number.isFinite(futures)) {
    return { error: "US10Y spot and futures must both be numbers, e.g. 4.92." };
  }
  if (spot <= 0 || spot > 20 || futures <= 0 || futures > 20) {
    return { error: "US10Y yields look wrong: enter percents such as 4.92 (a 10x quote like 49.2 is auto-corrected)." };
  }
  if (!Number.isFinite(threshold)) return { error: "Hold threshold must be a number, e.g. 0.02." };
  const yieldChange = futures - spot;
  const direction = yieldChange > threshold ? "UP" : yieldChange < -threshold ? "DOWN" : "HOLD";
  return { spot, futures, threshold, yieldChange, bps: yieldChange * 100, direction };
}

/**
 * BCH/BTC macro bias from FedWatch probabilities + US10Y.
 * Transparent score, -100 (dovish) to +100 (hawkish):
 *  - FedWatch expected move (cut -25, hike25 +25, hike50 +50 bps),
 *    scaled so a fully priced 25 bps move contributes +/-60.
 *  - US10Y level bands contribute -20..+20 (see README/card rules).
 *  - US10Y futures-spot spread contributes -20..+20, 0 inside the
 *    hold threshold and saturating at +/-5 bps.
 * Verdict: score >= +30 Hawkish, <= -30 Dovish, otherwise Neutral.
 * Probabilities are fractions (0-1); yields are percents.
 */
function computeCryptoBias(probabilities, us10y) {
  if (!probabilities || probabilities.error) {
    return { error: "FedWatch probabilities are unavailable." };
  }
  if (!us10y || us10y.error) {
    return { error: "US10Y inputs are unavailable." };
  }
  const { cut, hold, hike25, hike50 } = probabilities;
  const parts = [cut, hold, hike25, hike50];
  if (parts.some((v) => !Number.isFinite(v) || v < 0 || v > 1)) {
    return { error: "FedWatch probabilities must be fractions between 0 and 1." };
  }
  const sum = cut + hold + hike25 + hike50;
  if (Math.abs(sum - 1) > 0.02) {
    return { error: "FedWatch probabilities do not add to 100%." };
  }
  const { spot, futures, bps, threshold } = us10y;
  if (![spot, futures, bps, threshold].every(Number.isFinite)) {
    return { error: "US10Y spot, futures, spread and threshold must be numbers." };
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const expectedMoveBps = cut * -25 + hike25 * 25 + hike50 * 50;
  const fedScore = clamp(expectedMoveBps / 25, -1, 1) * 60;
  const yieldLevelScore =
    spot >= 5 ? 20 : spot >= 4.75 ? 10 : spot >= 4.5 ? 0 : spot >= 4.25 ? -10 : -20;
  const thresholdBps = Math.abs(threshold) * 100;
  const spreadScore =
    Math.abs(bps) <= thresholdBps ? 0 : clamp(bps / 5, -1, 1) * 20;
  const score = clamp(fedScore + yieldLevelScore + spreadScore, -100, 100);
  const verdict = score >= 30 ? "HAWKISH" : score <= -30 ? "DOVISH" : "NEUTRAL";
  const strength = Math.abs(score) >= 60 ? "strong" : Math.abs(score) >= 30 ? "mild" : "no clear";
  const headline =
    verdict === "HAWKISH"
      ? "🔴 Bad for crypto right now — money is moving to the US dollar and safe bonds, away from crypto"
      : verdict === "DOVISH"
        ? "🟢 Good for crypto right now — money is moving from the US dollar and safe bonds into crypto"
        : "🟡 Mixed for crypto right now — no clear money move either way";
  const explanation =
    verdict === "HAWKISH"
      ? "The Fed may raise rates, so money is moving to the US dollar and safe bonds, away from crypto like BCH/BTC. Traders call this “hawkish” — a headwind, like cycling into the wind."
      : verdict === "DOVISH"
        ? "The Fed may cut rates, so money is moving from the US dollar and safe bonds into crypto like BCH/BTC. Traders call this “dovish” — a tailwind, like wind pushing you forward."
        : "No clear money move either way. The Fed outlook and bond yields are not strongly pulling money into or out of BCH/BTC right now.";
  return {
    verdict, strength, headline, explanation, score,
    fedScore, yieldLevelScore, spreadScore,
    expectedMoveBps, cut, hold, totalHike: hike25 + hike50,
    spot, futures, spreadBps: bps
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    FOMC_DECISION_DATES,
    parseISODateUTC,
    nextFomcDecisionDate,
    getZQShortCodeFromDate,
    normalizeZQSymbol,
    normalizeYieldQuote,
    computeProbabilities,
    computeUS10Y,
    computeCryptoBias,
    parseNumberInput
  };
}

/* ------------------------------------------------------------------ */
/* Browser-only wiring below.                                          */
/* ------------------------------------------------------------------ */
if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const statusEl = $("status");
  const refreshBtn = $("refresh-btn");
  const effrDateEl = $("effr-date");
  const zqSymbolInput = $("zq-symbol");
  const effrNowInput = $("effr-now");
  const zqPriceInput = $("zq-price");
  const meetingDateInput = $("meeting-date");
  const meetingDayEl = $("meeting-day");
  const contractLabelEl = $("contract-label");
  const fedwatchErrorEl = $("fedwatch-error");
  const fedwatchNotesEl = $("fedwatch-notes");
  const probEls = {
    cut: $("prob-cut"),
    hold: $("prob-hold"),
    hike25: $("prob-hike25"),
    hike50: $("prob-hike50")
  };
  const barEls = {
    cut: $("bar-cut"),
    hold: $("bar-hold"),
    hike25: $("bar-hike25"),
    hike50: $("bar-hike50")
  };
  const sumCutEl = $("sum-cut");
  const sumHoldEl = $("sum-hold");
  const sumHikeEl = $("sum-hike");
  const sumCheckEl = $("sum-check");
  const us10ySpotInput = $("us10y-spot");
  const us10yFuturesInput = $("us10y-futures");
  const holdThresholdInput = $("hold-threshold");
  const us10yErrorEl = $("us10y-error");
  const yieldChangeEl = $("yield-change");
  const directionOutputEl = $("direction-output");
  const bpsOutputEl = $("bps-output");
  const biasOutputEl = $("bias-output");
  const cryptoBiasCardEl = $("crypto-bias-card");
  const cryptoBiasVerdictEl = $("crypto-bias-verdict");
  const cryptoBiasScoreEl = $("crypto-bias-score");
  const cryptoBiasInputsEl = $("crypto-bias-inputs");
  const cryptoBiasExplainEl = $("crypto-bias-explain");

  const allInputs = [
    zqSymbolInput, effrNowInput, zqPriceInput, meetingDateInput,
    us10ySpotInput, us10yFuturesInput, holdThresholdInput
  ];

  function saveInputs() {
    try {
      const data = {};
      for (const el of allInputs) data[el.id] = el.value;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (err) {
      /* storage unavailable (private mode etc.) — app still works */
    }
  }

  function restoreInputs() {
    let data = null;
    try {
      data = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch (err) {
      data = null;
    }
    if (data && typeof data === "object") {
      for (const el of allInputs) {
        if (typeof data[el.id] !== "string" || data[el.id].trim() === "") continue;
        // EFFR is read-only/NY Fed: never restore a bogus empty/0 value.
        if (el === effrNowInput) {
          const v = parseNumberInput(data[el.id]);
          if (!Number.isFinite(v) || v <= 0 || v > 20) continue;
        }
        el.value = data[el.id];
      }
    }
    // Never let a stale saved (or default) past meeting override auto-selection.
    const todayISO = toISODate(new Date());
    if (!parseISODateUTC(meetingDateInput.value) || meetingDateInput.value < todayISO) {
      const next = nextFomcDecisionDate(todayISO);
      if (next) meetingDateInput.value = next;
    }
    syncZQSymbolFromMeetingDate();
  }

  function syncZQSymbolFromMeetingDate() {
    const code = getZQShortCodeFromDate(meetingDateInput.value);
    if (code) zqSymbolInput.value = code;
  }

  function pct(fraction) {
    return `${(fraction * 100).toFixed(1)}%`;
  }

  function calculateFedWatch() {
    const result = computeProbabilities(
      parseNumberInput(effrNowInput.value),
      parseNumberInput(zqPriceInput.value),
      meetingDateInput.value
    );
    if (result.error) {
      fedwatchErrorEl.textContent = result.error;
      fedwatchErrorEl.hidden = false;
      return result;
    }
    fedwatchErrorEl.hidden = true;

    meetingDayEl.textContent = String(result.day);
    contractLabelEl.textContent = `${MONTHS[result.monthIndex]}/${result.year}`;

    for (const key of ["cut", "hold", "hike25", "hike50"]) {
      probEls[key].textContent = pct(result[key]);
      barEls[key].style.width = `${Math.max(0, Math.min(100, result[key] * 100))}%`;
    }
    sumCutEl.textContent = pct(result.cut);
    sumHoldEl.textContent = pct(result.hold);
    sumHikeEl.innerHTML = `${pct(result.totalHike)} <span class="muted">(Hike)</span>`;
    const sumPct = result.sum * 100;
    sumCheckEl.textContent =
      Math.abs(sumPct - 100) < 0.05
        ? `Sum check: ${sumPct.toFixed(1)}% ✓`
        : `Sum check: ${sumPct.toFixed(1)}% — does not add to 100%, check inputs`;

    fedwatchNotesEl.textContent =
      `Implied month avg: ${result.impliedMonthlyAvg.toFixed(3)}% | ` +
      `Implied post-meeting rate: ${result.impliedPostMeetingRate.toFixed(4)}% | ` +
      `Implied move: ${result.impliedChangeBps.toFixed(2)} bps ` +
      `(${result.daysBefore}d pre / ${result.daysFromMeeting}d post)`;
    return result;
  }

  function calculateUS10Y() {
    const result = computeUS10Y(
      parseNumberInput(us10ySpotInput.value),
      parseNumberInput(us10yFuturesInput.value),
      parseNumberInput(holdThresholdInput.value)
    );
    if (result.error) {
      us10yErrorEl.textContent = result.error;
      us10yErrorEl.hidden = false;
      return result;
    }
    us10yErrorEl.hidden = true;
    // Reflect any 10x-quote correction back into the inputs.
    if (parseNumberInput(us10ySpotInput.value) !== result.spot) us10ySpotInput.value = result.spot.toFixed(3);
    if (parseNumberInput(us10yFuturesInput.value) !== result.futures) {
      us10yFuturesInput.value = result.futures.toFixed(3);
    }

    yieldChangeEl.textContent = result.yieldChange.toFixed(3);
    bpsOutputEl.textContent = result.bps.toFixed(1);

    const cls = result.direction.toLowerCase();
    directionOutputEl.className = `signal-value ${cls}`;
    biasOutputEl.className = `signal-value ${cls}`;
    directionOutputEl.textContent = result.direction;
    biasOutputEl.textContent =
      result.direction === "UP"
        ? "USD UP / HAWKISH (Crypto & Gold BEAR)"
        : result.direction === "DOWN"
          ? "USD DOWN / DOVISH (Crypto & Gold BULL)"
          : "NEUTRAL / RANGEBOUND";
    return result;
  }

  function updateCryptoBias(probabilities, us10y) {
    const bias = computeCryptoBias(probabilities, us10y);
    if (bias.error) {
      cryptoBiasCardEl.className = "card bias-card bias-unavailable";
      cryptoBiasVerdictEl.textContent = "⚪ Cannot tell right now";
      cryptoBiasExplainEl.textContent = "Check the highlighted inputs below, then this card will update.";
      cryptoBiasScoreEl.textContent = "Pressure: --";
      cryptoBiasInputsEl.textContent = bias.error;
      return;
    }
    cryptoBiasCardEl.className = `card bias-card bias-${bias.verdict.toLowerCase()}`;
    cryptoBiasVerdictEl.textContent = bias.headline;
    cryptoBiasExplainEl.textContent = bias.explanation;
    const pressureWord =
      bias.verdict === "HAWKISH"
        ? bias.strength === "strong" ? "strongly bad" : "a little bad"
        : bias.verdict === "DOVISH"
          ? bias.strength === "strong" ? "strongly good" : "a little good"
          : "mixed";
    cryptoBiasScoreEl.textContent =
      `Pressure: ${bias.score >= 0 ? "+" : ""}${bias.score.toFixed(0)} (${pressureWord})`;
    const signed = (v, digits = 0) => `${v >= 0 ? "+" : ""}${v.toFixed(digits)}`;
    cryptoBiasInputsEl.textContent =
      `Why: the market thinks the next Fed meeting is ${pct(bias.totalHike)} raise rates, ` +
      `${pct(bias.hold)} no change, ${pct(bias.cut)} cut rates. ` +
      `Safe US 10-year bonds pay ${bias.spot.toFixed(2)}% a year. ` +
      `Numbers: Fed ${signed(bias.fedScore)} pts · bond yield ${signed(bias.yieldLevelScore)} pts · ` +
      `bond direction ${signed(bias.spreadScore)} pts.`;
  }

  function recalculateAndSave() {
    const probabilities = calculateFedWatch();
    const us10y = calculateUS10Y();
    updateCryptoBias(probabilities, us10y);
    saveInputs();
  }

  // Fetch EFFR from official NY Fed Markets Data API (CORS-enabled JSON)
  async function fetchEFFR() {
    const url = "https://markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json";
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`NY Fed HTTP ${res.status}`);
    const data = await res.json();
    const latest = data?.refRates?.[0];
    if (!latest || typeof latest.percentRate !== "number") {
      throw new Error("Unexpected NY Fed EFFR payload");
    }
    return { rate: latest.percentRate, date: latest.effectiveDate };
  }

  function extractYahooPrice(json, symbol) {
    const result = json?.chart?.result?.[0];
    if (!result) throw new Error(`Empty chart result for ${symbol}`);
    const meta = result.meta || {};
    const closes = result.indicators?.quote?.[0]?.close || [];
    const lastClose = [...closes]
      .reverse()
      .find((v) => typeof v === "number" && Number.isFinite(v));
    const price =
      (typeof meta.regularMarketPrice === "number" && Number.isFinite(meta.regularMarketPrice)
        ? meta.regularMarketPrice
        : null) ??
      lastClose ??
      meta.chartPreviousClose ??
      meta.previousClose;
    if (typeof price === "number" && Number.isFinite(price)) return price;
    throw new Error(`No numeric price found for ${symbol}`);
  }

  // Priority: Cloudflare Worker -> Corsfix -> Fallback Relays -> Manual Input
  async function fetchYahooQuote(symbol) {
    const encodedSymbol = encodeURIComponent(symbol);
    const targets = [
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodedSymbol}?interval=1d&range=1mo`,
      `https://query2.finance.yahoo.com/v8/finance/chart/${encodedSymbol}?interval=1d&range=1mo`
    ];
    const relayBuilders = [
      (url) => `${WORKER_PROXY_BASE}/?url=${encodeURIComponent(url)}`,
      (url) => `https://proxy.corsfix.com/?${encodeURIComponent(url)}`,
      (url) => `https://corsproxy.io/?${encodeURIComponent(url)}`,
      (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
      (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`
    ];
    let lastErr;
    for (const buildRelayUrl of relayBuilders) {
      for (const target of targets) {
        try {
          const res = await fetch(buildRelayUrl(target), { signal: AbortSignal.timeout(6000) });
          if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
          const json = await res.json();
          return extractYahooPrice(json, symbol);
        } catch (err) {
          lastErr = err;
        }
      }
    }
    throw lastErr || new Error(`All feeds failed for ${symbol}`);
  }

  async function syncAllFeeds() {
    refreshBtn.disabled = true;
    statusEl.textContent = "Syncing NY Fed EFFR & market quotes...";
    const zqYahooTicker = normalizeZQSymbol(zqSymbolInput.value, meetingDateInput.value);

    const [effrRes, zqRes, tnxRes, futRes] = await Promise.allSettled([
      fetchEFFR(),
      fetchYahooQuote(zqYahooTicker),
      fetchYahooQuote("^TNX"),
      fetchYahooQuote("10Y=F")
    ]);

    const notes = [];
    if (effrRes.status === "fulfilled") {
      effrNowInput.value = effrRes.value.rate.toFixed(2);
      effrDateEl.textContent = `EFFR date: ${effrRes.value.date}`;
      notes.push("EFFR ok");
    } else {
      notes.push("EFFR feed failed, keeping last value");
    }
    if (zqRes.status === "fulfilled") {
      zqPriceInput.value = zqRes.value.toFixed(3);
      notes.push(`${zqYahooTicker} ok`);
    } else {
      notes.push(`${zqYahooTicker} manual`);
    }
    if (tnxRes.status === "fulfilled") {
      us10ySpotInput.value = normalizeYieldQuote(tnxRes.value).toFixed(3);
      notes.push("^TNX ok");
    } else {
      notes.push("^TNX manual");
    }
    if (futRes.status === "fulfilled") {
      us10yFuturesInput.value = normalizeYieldQuote(futRes.value).toFixed(3);
      notes.push("10Y=F ok");
    } else {
      notes.push("10Y=F manual");
    }

    recalculateAndSave();
    statusEl.textContent = `Last sync: ${new Date().toLocaleTimeString()} (hourly) — ${notes.join(" | ")}`;
    refreshBtn.disabled = false;
  }

  meetingDateInput.addEventListener("input", () => {
    syncZQSymbolFromMeetingDate();
    recalculateAndSave();
  });
  // EFFR is read-only, so it gets no input listener.
  [zqSymbolInput, zqPriceInput].forEach((el) =>
    el.addEventListener("input", recalculateAndSave)
  );
  [us10ySpotInput, us10yFuturesInput, holdThresholdInput].forEach((el) =>
    el.addEventListener("input", recalculateAndSave)
  );
  refreshBtn.addEventListener("click", syncAllFeeds);

  restoreInputs();
  recalculateAndSave();
  syncAllFeeds();
  setInterval(() => {
    if (document.visibilityState === "visible") syncAllFeeds();
  }, ONE_HOUR_MS);
}
