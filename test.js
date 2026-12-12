"use strict";
/* Sanity tests for the pure logic in app.js. Run: node test.js */
const assert = require("node:assert");
const {
  nextFomcDecisionDate,
  getZQShortCodeFromDate,
  normalizeZQSymbol,
  normalizeYieldQuote,
  computeProbabilities,
  computeUS10Y,
  parseNumberInput
} = require("./app.js");

const approx = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// Next-meeting selection, incl. revised 2027 schedule (no Oct decision).
assert.strictEqual(nextFomcDecisionDate("2026-12-12"), "2027-01-27");
assert.strictEqual(nextFomcDecisionDate("2027-01-27"), "2027-01-27");
assert.strictEqual(nextFomcDecisionDate("2027-01-28"), "2027-03-17");
assert.strictEqual(nextFomcDecisionDate("2027-06-01"), "2027-06-09");
assert.strictEqual(nextFomcDecisionDate("2027-09-16"), "2027-11-17"); // Oct = strategy, no decision
assert.strictEqual(nextFomcDecisionDate("2028-06-01"), null);

// Contract codes from meeting date.
assert.strictEqual(getZQShortCodeFromDate("2027-01-27"), "ZQF7");
assert.strictEqual(getZQShortCodeFromDate("2026-12-09"), "ZQZ6");
assert.strictEqual(getZQShortCodeFromDate("2027-11-17"), "ZQX7");
assert.strictEqual(getZQShortCodeFromDate("not-a-date"), null);
assert.strictEqual(getZQShortCodeFromDate("2027-02-30"), null);

// Yahoo symbol normalisation, incl. decade bug fix via meeting year.
assert.strictEqual(normalizeZQSymbol("ZQF7", "2027-01-27"), "ZQF27.CBT");
assert.strictEqual(normalizeZQSymbol("ZQZ6", "2026-12-09"), "ZQZ26.CBT");
assert.strictEqual(normalizeZQSymbol("ZQF0", "2030-01-30"), "ZQF30.CBT"); // not ZQF20
assert.strictEqual(normalizeZQSymbol("zqf7", "2027-01-27"), "ZQF27.CBT");
assert.strictEqual(normalizeZQSymbol("ZQF27.CBT", "2027-01-27"), "ZQF27.CBT");
assert.strictEqual(normalizeZQSymbol("ZQF0", null, "2029-06-01"), "ZQF30.CBT");

// ^TNX 10x quote guard.
assert.ok(approx(normalizeYieldQuote(49.49), 4.949));
assert.ok(approx(normalizeYieldQuote(4.949), 4.949));
assert.ok(approx(normalizeYieldQuote(494.9), 4.949));

// Probability maths: EFFR 4.00, meeting 27 Jan 2027 (31 days, 26 pre / 5 post).
// ZQ price for exactly +25 bps post-meeting: avg = (4.00*26 + 4.25*5)/31.
const avg25 = (4.0 * 26 + 4.25 * 5) / 31;
let r = computeProbabilities(4.0, 100 - avg25, "2027-01-27");
assert.ok(approx(r.hike25, 1, 1e-9), `hike25=${r.hike25}`);
assert.ok(approx(r.sum, 1, 1e-9));

// No move priced: ZQ = 100 - EFFR -> 100% hold.
r = computeProbabilities(4.33, 100 - 4.33, "2027-03-17");
assert.ok(approx(r.hold, 1, 1e-9), `hold=${r.hold}`);
assert.ok(approx(r.sum, 1, 1e-9));

// Half a hike priced (+12.5 bps) -> 50/50 hold/hike25.
const avg125 = (4.0 * 26 + 4.125 * 5) / 31;
r = computeProbabilities(4.0, 100 - avg125, "2027-01-27");
assert.ok(approx(r.hike25, 0.5, 1e-9) && approx(r.hold, 0.5, 1e-9));
assert.ok(approx(r.sum, 1, 1e-9));

// Cut side: -25 bps priced -> 100% cut, sum still 100%.
const avgCut = (4.0 * 26 + 3.75 * 5) / 31;
r = computeProbabilities(4.0, 100 - avgCut, "2027-01-27");
assert.ok(approx(r.cut, 1, 1e-9) && approx(r.sum, 1, 1e-9));

// Validation errors instead of silent failure.
assert.ok(computeProbabilities(NaN, 95.9, "2027-01-27").error);
assert.ok(computeProbabilities(4.0, 12.3, "2027-01-27").error);
assert.ok(computeProbabilities(4.0, 95.9, "2027-13-01").error);
assert.ok(computeProbabilities(99, 95.9, "2027-01-27").error);

// US10Y direction + 10x correction.
let u = computeUS10Y(49.2, 4.949, 0.02);
assert.ok(approx(u.spot, 4.92) && u.direction === "UP");
u = computeUS10Y(4.92, 4.90, 0.02);
assert.strictEqual(u.direction, "HOLD");
u = computeUS10Y(4.92, 4.85, 0.02);
assert.strictEqual(u.direction, "DOWN");
assert.ok(computeUS10Y(NaN, 4.9, 0.02).error);

// Empty input is a validation error, never silently 0.
assert.ok(Number.isNaN(parseNumberInput("")));
assert.ok(Number.isNaN(parseNumberInput("   ")));
assert.ok(Number.isNaN(parseNumberInput("abc")));
assert.strictEqual(parseNumberInput("4.14"), 4.14);
assert.ok(computeProbabilities(parseNumberInput(""), 95.9, "2027-01-27").error);
assert.ok(computeProbabilities(0, 95.9, "2027-01-27").error);
assert.ok(computeUS10Y(parseNumberInput(""), 4.9, 0.02).error);
assert.ok(computeUS10Y(4.92, 4.949, parseNumberInput("")).error);

console.log("All FedWatch v2 sanity tests passed.");
