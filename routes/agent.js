const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const logger = require('../utils/logger');
const { runAgent } = require('../agent/graph');
const { parseChatRequest } = require('../utils/chatRequest');
const { SAFETY_NOTICE } = require('../agent/guardrail');

const JWT_SECRET = process.env.JWT_SECRET; // validated at startup in server.js

function optionalAuth(req, _res, next) {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    try { req.user = jwt.verify(auth.slice(7), JWT_SECRET); } catch {}
  }
  next();
}

// POST /agent — run a message through the LangGraph agent (triage → route → answer).
// Non-streaming JSON. The streaming /ask route is unchanged.
router.post('/', optionalAuth, async (req, res) => {
  const parsed = parseChatRequest(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const r = await runAgent(parsed.userMessage, { history: parsed.priorMessages, profile: parsed.profile });
    res.json({
      route: r.route,
      reply: r.answer,
      sources: r.chunks.map((c) => ({ source: c.source, url: c.url, topic: c.topic })),
      structuredFacts: r.structuredFacts,
      trace: r.trace,
    });
  } catch (err) {
    logger.error('/agent', { error: err.message });
    res.status(500).json({ error: `The agent could not answer right now. Please try again. ${SAFETY_NOTICE}` });
  }
});

module.exports = router;
