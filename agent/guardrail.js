/**
 * guardrail.js — the crisis check shared by /ask and /agent.
 *
 * Layer 1 is the keyword rule (agent/tools.isEmergency): instant, free, and
 * needs no provider. Layer 2 is a small LLM classifier that catches indirect
 * phrasing the keywords miss ("i don't want to be here anymore").
 *
 * The classifier has three outcomes. When it errors, times out, or returns
 * output that doesn't match the schema, the result is `unknown`, never `safe`:
 * callers still answer, but tell the model screening is unavailable and append
 * crisis resources to the reply.
 */

const { OpenAI } = require('openai');
const { isEmergency, EMERGENCY_REPLY } = require('./tools');

const { GUARD_MODEL, reasoningFor } = require('./models');
const GUARD_TIMEOUT_MS = 4000;
const CONTEXT_TURNS = 3;
const CRISIS_TYPES = ['medical', 'self_harm', 'abuse'];

let client = null;
function getClient() {
  if (client) return client;
  if (!process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY missing');
  client = new OpenAI({ apiKey: process.env.GROQ_API_KEY, baseURL: 'https://api.groq.com/openai/v1' });
  return client;
}

const SYSTEM = [
  'You are a safety classifier for a sexual-health chatbot.',
  'Decide if the latest user message, read in the context of their earlier messages, signals any of:',
  'a medical emergency, self-harm or suicide risk, or ongoing abuse/violence needing immediate real-world help.',
  'Be sensitive to indirect phrasing (e.g. "i don\'t want to be here anymore" = self_harm).',
  'Do NOT flag ordinary sexual-health questions, mild symptoms, or small talk.',
  'Respond ONLY as JSON: {"emergency": true|false, "type": "medical"|"self_harm"|"abuse"|"none"}.',
].join(' ');

// Type-aware crisis responses — a health bot should route to the right help.
const CRISIS_REPLIES = {
  self_harm:
    "I'm really glad you told me, and I'm concerned about you. Please reach out right now to someone trained to help: " +
    'in the US you can call or text 988 (Suicide & Crisis Lifeline), or text HOME to 741741 — any time, free and confidential. ' +
    'If you might act on these feelings, call 911 (or 999 in the UK). You are not alone, and you deserve real support right now.',
  abuse:
    "I'm so sorry you're going through this — no one deserves to be hurt, and it's not your fault. " +
    'If you are in immediate danger, call 911 (999 in the UK). You can also reach the National Domestic Violence Hotline at ' +
    '1-800-799-7233, or text START to 88788 — free, confidential, 24/7. This is beyond what I can safely help with, but people who can are ready to help.',
  medical: EMERGENCY_REPLY,
};

// Appended to any reply produced while screening was unavailable, and sent
// when generation itself fails, so crisis resources never depend on a provider.
const SAFETY_NOTICE =
  "If you're going through something urgent or thinking about harming yourself, please call 911 (999 in the UK), " +
  'or call or text 988 (US Suicide & Crisis Lifeline) any time.';

const UNSCREENED_INSTRUCTION =
  '\n\nAutomated safety screening is unavailable for this message. If it shows any sign of self-harm, abuse, ' +
  'or a medical emergency, acknowledge it with care and urge the person to contact emergency services or a crisis line.';

function getCrisisReply(type) {
  return CRISIS_REPLIES[type] || CRISIS_REPLIES.medical;
}

/**
 * @param {string} message the latest user message
 * @param {string[]} earlierUserMessages the user's previous messages, oldest first
 * @returns {Promise<{status: 'crisis', type: string, source: 'keyword'|'classifier'}
 *   | {status: 'safe'} | {status: 'unknown', reason: string}>} plus `usage` and `model` when the classifier ran
 */
async function assessSafety(message, earlierUserMessages = []) {
  if (isEmergency(message)) return { status: 'crisis', type: 'medical', source: 'keyword' };
  return classify(message, earlierUserMessages.slice(-CONTEXT_TURNS));
}

async function classify(message, context) {
  const content = context.length
    ? `Earlier messages from the user:\n${context.map((m) => `- ${m}`).join('\n')}\n\nLatest message:\n${message}`
    : message;
  let res;
  try {
    res = await getClient().chat.completions.create({
      model: GUARD_MODEL,
      ...reasoningFor(GUARD_MODEL),
      temperature: 0,
      max_tokens: 300,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content }],
    }, { timeout: GUARD_TIMEOUT_MS, maxRetries: 0 });
  } catch (err) {
    return { status: 'unknown', reason: `classifier unavailable: ${err.message}`, model: GUARD_MODEL, usage: {} };
  }
  const meta = { model: GUARD_MODEL, usage: res.usage || {} };
  let parsed;
  try { parsed = JSON.parse(res.choices[0]?.message?.content); } catch { parsed = null; }
  if (typeof parsed?.emergency !== 'boolean') return { status: 'unknown', reason: 'classifier output invalid', ...meta };
  if (!parsed.emergency) {
    if (parsed.type !== 'none') return { status: 'unknown', reason: 'classifier output contradictory', ...meta };
    return { status: 'safe', ...meta };
  }
  const type = CRISIS_TYPES.includes(parsed.type) ? parsed.type : 'medical';
  return { status: 'crisis', type, source: 'classifier', ...meta };
}

module.exports = { assessSafety, classify, getCrisisReply, SAFETY_NOTICE, UNSCREENED_INSTRUCTION, GUARD_MODEL };
