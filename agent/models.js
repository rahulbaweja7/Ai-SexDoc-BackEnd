/**
 * Groq models used by the app and its evals, in one place.
 *
 * Groq retired the Llama 3.x models SERA launched on (llama-3.3-70b-versatile,
 * llama-3.1-8b-instant); both now return 404. The guard replacement scored the
 * same 12/12 crisis recall and 0/6 false positives on eval/safety-set.json.
 *
 * gpt-oss models reason before answering. Low effort keeps latency near the old
 * models, and hiding the reasoning keeps it out of the streamed reply. Reasoning
 * tokens count toward max_tokens, so caps must leave room for them.
 */

const GEN_MODEL = process.env.GEN_MODEL || 'openai/gpt-oss-120b';
const GUARD_MODEL = process.env.GUARD_MODEL || 'openai/gpt-oss-20b';
// Only gpt-oss accepts these parameters, so an env override to another model family still works.
const reasoningFor = (model) => (model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low', include_reasoning: false } : {});

module.exports = { GEN_MODEL, GUARD_MODEL, reasoningFor };
