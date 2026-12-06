/**
 * trace.js — lightweight request tracing + token-cost accounting.
 *
 * recordTrace() is fire-and-forget: it never throws into the request path and
 * never blocks the response (call it after res.end()). If the DB is down, the
 * trace is simply dropped.
 */

const mongoose = require('mongoose');
const Trace = require('./models/Trace');

// Groq pricing per 1M tokens (USD), from Groq's per-model docs pages (Dec 2026).
// Groq's models table lists lower prices; these are the conservative figures.
const PRICING = {
  'openai/gpt-oss-120b': { input: 0.33, output: 0.71 },
  'openai/gpt-oss-20b':  { input: 0.17, output: 0.36 },
};

function costOf(model, promptTokens = 0, completionTokens = 0) {
  const p = PRICING[model] || { input: 0, output: 0 };
  return (promptTokens / 1e6) * p.input + (completionTokens / 1e6) * p.output;
}

function recordTrace(data) {
  // Only try if a DB connection is up; otherwise silently skip.
  if (mongoose.connection.readyState !== 1) return;
  Trace.create(data).catch(() => {});
}

module.exports = { recordTrace, costOf, PRICING };
