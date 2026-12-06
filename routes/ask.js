const express = require('express');
const router = express.Router();
const { OpenAI } = require("openai");
const jwt = require('jsonwebtoken');
const { retrieve, formatChunksAsContext } = require('../utils/retrieve');
const { isMultiPart, splitParts, factLookup } = require('../agent/tools');
const { assessSafety, getCrisisReply, SAFETY_NOTICE, UNSCREENED_INSTRUCTION } = require('../agent/guardrail');
const { parseChatRequest, earlierUserMessages } = require('../utils/chatRequest');
const { recordTrace, costOf } = require('../utils/trace');
const logger = require('../utils/logger');

const { GEN_MODEL, reasoningFor } = require('../agent/models');

const JWT_SECRET = process.env.JWT_SECRET; // validated at startup in server.js

// Optional auth — attaches req.user if token present, but does not block unauthenticated requests
// This allows logged-out users to still chat, while logged-in users get their profile injected
function optionalAuth(req, _res, next) {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    try { req.user = jwt.verify(auth.slice(7), JWT_SECRET); } catch {}
  }
  next();
}

let cachedClient = null;
function getClient() {
  if (cachedClient) return cachedClient;
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is missing. Set it in your .env file.');
  cachedClient = new OpenAI({ apiKey, baseURL: 'https://api.groq.com/openai/v1' });
  return cachedClient;
}

const UNAVAILABLE_REPLY = "I'm having trouble answering right now — please try again in a moment.";

const SYSTEM_PROMPT = `You are SERA — a warm, non-judgmental sexual health guide. Answer like a knowledgeable friend: honest, concise, never preachy. Keep responses short and conversational — 2 to 4 sentences unless the question genuinely needs more detail. Use plain language, no unnecessary lists or headers. If someone seems distressed, acknowledge their feelings first. Topics: sexual health, relationships, contraception, STIs, anatomy, intimacy.`;

function buildProfileContext(profile) {
  if (!profile || !Object.keys(profile).length) return '';
  const parts = [];
  if (profile.name) parts.push(`The user's name is ${profile.name} — use their name naturally occasionally.`);
  if (profile.identity && profile.identity !== 'prefer not to say') parts.push(`They identify as ${profile.identity}.`);
  if (profile.age && profile.age !== 'prefer not to say') parts.push(`They are ${profile.age} years old.`);
  if (profile.topic) parts.push(`They said they're most looking for support with: ${profile.topic}.`);
  return parts.length ? '\n\nUser profile: ' + parts.join(' ') : '';
}

router.post('/', optionalAuth, async (req, res) => {
  const parsed = parseChatRequest(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { userMessage, priorMessages, profile } = parsed;

  const startMs = Date.now();
  const userId = req.user?.userId || 'anonymous';

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  const finish = () => { res.write('data: [DONE]\n\n'); res.end(); };

  // Stream a ready-made reply (used for the no-LLM emergency/fallback routes).
  function streamCanned(route, text, extra = {}) {
    send({ token: text });
    finish();
    const totalMs = Date.now() - startMs;
    logger.info('/ask:route', { userId, route, latencyMs: totalMs });
    recordTrace({ route, totalMs, ...extra });
  }

  let tokenCount = 0;
  try {
    // ── Agent step 1: safety (keyword rule, then LLM classifier). Retrieval runs
    // alongside the classifier, but a crisis is answered without waiting for it. ──
    const safetyPending = assessSafety(userMessage, earlierUserMessages(priorMessages));
    const retrievalStart = Date.now();
    const retrieval = retrieve(userMessage);
    const safety = await safetyPending;
    const guardrailCost = costOf(safety.model, safety.usage?.prompt_tokens, safety.usage?.completion_tokens);

    if (safety.status === 'crisis') {
      return streamCanned(`emergency:${safety.source === 'keyword' ? 'keyword' : safety.type}`, getCrisisReply(safety.type), {
        guardrailType: safety.type, costUsd: guardrailCost,
      });
    }
    const unscreened = safety.status === 'unknown';
    if (unscreened) logger.warn('/ask:safety-unknown', { userId, reason: safety.reason });

    let chunks = await retrieval;
    const retrievalMs = Date.now() - retrievalStart;

    // ── Agent step 2: decompose multi-part questions (retrieve each part) ──
    if (isMultiPart(userMessage)) {
      const parts = splitParts(userMessage);
      const perPart = await Promise.all(parts.map(p => retrieve(p)));
      const seen = new Set();
      const merged = [];
      for (const list of perPart) for (const c of list) if (!seen.has(c.text)) { seen.add(c.text); merged.push(c); }
      if (merged.length) chunks = merged.slice(0, 4);
    }

    // ── Agent step 3: tool — deterministic structured facts (exact numbers) ──
    const facts = factLookup(userMessage);
    const toolContext = facts.length
      ? `\n\nVerified exact figures (use these numbers precisely):\n${facts.map(f => `- ${f}`).join('\n')}`
      : '';

    const ragContext = formatChunksAsContext(chunks);

    // ── Agent step 4: when there are no grounded facts, let the model handle it
    // conversationally but stay in scope. This covers greetings, casual slang
    // ("wassgood"), and off-topic redirection via understanding, not keyword lists. ──
    const noGrounding = chunks.length === 0;
    const scopeInstruction = noGrounding
      ? "\n\nYou found no verified sources for this particular message. If it is a greeting or small talk, reply warmly and briefly. If it is within your focus (sexual health, relationships, contraception, STIs, anatomy, intimacy, bodies, sexuality), answer helpfully from general knowledge but do NOT invent specific statistics or medical claims. If it is clearly about an unrelated topic (cooking, sports, coding, general trivia, etc.), gently say that is outside what you help with and steer back to your focus. Keep it short and warm."
      : '';

    logger.info('/ask', {
      userId,
      route: noGrounding ? 'answer:no-source' : 'answer',
      ragChunks: chunks.length,
      ragSources: chunks.map(c => c.source),
      toolFacts: facts.length,
      historyLength: priorMessages.length,
      unscreened,
    });

    // ── Agent step 5: stream the answer (include_usage → capture token counts) ──
    const genStart = Date.now();
    const stream = await getClient().chat.completions.create({
      model: GEN_MODEL,
      ...reasoningFor(GEN_MODEL),
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT + buildProfileContext(profile) + ragContext + toolContext + scopeInstruction + (unscreened ? UNSCREENED_INSTRUCTION : '') },
        ...priorMessages,
        { role: 'user', content: userMessage },
      ],
    });

    let usage = null;
    for await (const chunk of stream) {
      const token = chunk.choices[0]?.delta?.content;
      if (token) { send({ token }); tokenCount++; }
      if (chunk.usage) usage = chunk.usage; // final chunk carries usage
    }
    if (unscreened) send({ token: `\n\n${SAFETY_NOTICE}` });
    const generationMs = Date.now() - genStart;

    logger.info('/ask:complete', {
      userId,
      latencyMs: Date.now() - startMs,
      tokensStreamed: tokenCount,
      ragChunks: chunks.length,
    });

    finish();

    // Fire-and-forget trace (no question/answer text stored — privacy).
    const genCost = costOf(GEN_MODEL, usage?.prompt_tokens, usage?.completion_tokens);
    recordTrace({
      route: noGrounding ? 'answer:no-source' : 'answer',
      model: GEN_MODEL,
      ragChunks: chunks.length,
      ragSources: [...new Set(chunks.map(c => c.source))],
      toolFacts: facts.length,
      guardrailType: unscreened ? 'unknown' : 'none',
      promptTokens: usage?.prompt_tokens || 0,
      completionTokens: usage?.completion_tokens || 0,
      costUsd: genCost + guardrailCost,
      retrievalMs,
      generationMs,
      totalMs: Date.now() - startMs,
    });
  } catch (err) {
    logger.error('/ask', { userId, error: err.message, latencyMs: Date.now() - startMs });
    // Nothing streamed yet: answer with crisis resources rather than an error.
    if (!tokenCount) return streamCanned('fallback:error', `${UNAVAILABLE_REPLY} ${SAFETY_NOTICE}`);
    send({ error: `The response was interrupted. Please try again. ${SAFETY_NOTICE}` });
    res.end();
  }
});

module.exports = router;
module.exports.buildProfileContext = buildProfileContext;
module.exports.SYSTEM_PROMPT = SYSTEM_PROMPT;
