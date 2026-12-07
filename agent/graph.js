/**
 * graph.js — the SERA agentic layer, built with LangGraph.js.
 *
 * Instead of one straight line (question → answer), the agent routes each
 * message through a small graph with decision points:
 *
 *   START → screen ─┬─ crisis → emergency (canned crisis response) → END
 *                   └─ retrieve → triage ─┬─ decline   → (canned out-of-scope reply) → END
 *                                         ├─ decompose → tool → answer → END
 *                                         └─ answer    → tool → answer → END
 *
 * Design choices that keep it cheap and safe:
 *   - safety is the same keyword rule + LLM classifier /ask uses (agent/guardrail)
 *   - triage uses rules + retrieval confidence (Phase 2 rerank scores) — no LLM call
 *   - emergency/decline responses are canned — no LLM call, fully deterministic
 *   - a structured fact tool supplies exact numbers instead of trusting the LLM
 *   - besides the classifier, only the `answer` node calls Groq
 */

const { StateGraph, Annotation, START, END } = require('@langchain/langgraph');
const { OpenAI } = require('openai');
const { retrieve, formatChunksAsContext } = require('../utils/retrieve');
const { buildProfileContext, SYSTEM_PROMPT } = require('../routes/ask');
const { isEmergency, isSmallTalk, isMultiPart, splitParts, factLookup, DECLINE_REPLY } = require('./tools');
const { assessSafety, getCrisisReply, SAFETY_NOTICE, UNSCREENED_INSTRUCTION } = require('./guardrail');

const { GEN_MODEL, reasoningFor } = require('./models');

let groq = null;
function getGroq() {
  if (groq) return groq;
  if (!process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is missing');
  groq = new OpenAI({ apiKey: process.env.GROQ_API_KEY, baseURL: 'https://api.groq.com/openai/v1' });
  return groq;
}

// ── Graph state ──────────────────────────────────────────────────────────────
const S = Annotation.Root({
  question: Annotation(),
  history: Annotation(), // [{ role, content }] — normalized by utils/chatRequest
  safety: Annotation(),
  profile: Annotation(),
  chunks: Annotation({ reducer: (_a, b) => b, default: () => [] }),
  topScore: Annotation(),
  route: Annotation(),
  structuredFacts: Annotation({ reducer: (_a, b) => b, default: () => [] }),
  answer: Annotation(),
  trace: Annotation({ reducer: (a, b) => [...(a || []), ...(b || [])], default: () => [] }),
});

// ── Nodes ────────────────────────────────────────────────────────────────────
async function screenNode(state) {
  const earlier = (state.history || []).filter((m) => m.role === 'user').map((m) => m.content);
  const safety = await assessSafety(state.question, earlier);
  return { safety, trace: [`safety: ${safety.status}${safety.type ? ` (${safety.type}, ${safety.source})` : ''}`] };
}

const unscreened = (state) => state.safety?.status === 'unknown';
const withNotice = (state, text) => (unscreened(state) ? `${text}\n\n${SAFETY_NOTICE}` : text);

async function retrieveNode(state) {
  const chunks = await retrieve(state.question);
  const topScore = chunks[0]?.rerankScore ?? chunks[0]?.score ?? 0;
  return { chunks, topScore, trace: [`retrieve: ${chunks.length} chunk(s), top=${topScore.toFixed?.(2) ?? topScore}`] };
}

function triageNode(state) {
  if (!state.chunks.length) {
    // Greetings/small talk are in scope conversationally — answer warmly.
    if (isSmallTalk(state.question)) return { route: 'answer', trace: ['triage → answer (small talk)'] };
    return { route: 'decline', trace: ['triage → decline (no confident sources)'] };
  }
  if (isMultiPart(state.question)) return { route: 'decompose', trace: ['triage → decompose (multi-part)'] };
  return { route: 'answer', trace: ['triage → answer'] };
}

async function decomposeNode(state) {
  const parts = splitParts(state.question);
  const perPart = await Promise.all(parts.map((p) => retrieve(p)));
  const seen = new Set();
  const merged = [];
  for (const list of perPart) {
    for (const c of list) {
      if (!seen.has(c.text)) { seen.add(c.text); merged.push(c); }
    }
  }
  return { chunks: merged.slice(0, 4), trace: [`decompose: ${parts.length} parts → ${merged.length} unique chunk(s)`] };
}

function toolNode(state) {
  const facts = factLookup(state.question);
  return { structuredFacts: facts, trace: [facts.length ? `tool: factLookup → ${facts.length} verified fact(s)` : 'tool: no structured facts'] };
}

async function answerNode(state) {
  const ragContext = formatChunksAsContext(state.chunks);
  const toolContext = state.structuredFacts?.length
    ? `\n\nVerified exact figures (use these numbers precisely):\n${state.structuredFacts.map((f) => `- ${f}`).join('\n')}`
    : '';
  const completion = await getGroq().chat.completions.create({
    model: GEN_MODEL,
    ...reasoningFor(GEN_MODEL),
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT + buildProfileContext(state.profile) + ragContext + toolContext + (unscreened(state) ? UNSCREENED_INSTRUCTION : '') },
      ...(state.history || []),
      { role: 'user', content: state.question },
    ],
  });
  return { answer: withNotice(state, completion.choices[0]?.message?.content || ''), trace: ['answer: generated'] };
}

function emergencyNode(state) {
  return { route: 'emergency', answer: getCrisisReply(state.safety.type), trace: ['emergency: canned crisis response'] };
}

function declineNode(state) {
  return { answer: withNotice(state, DECLINE_REPLY), trace: ['decline: canned out-of-scope reply'] };
}

// ── Assemble the graph ───────────────────────────────────────────────────────
const workflow = new StateGraph(S)
  .addNode('screen', screenNode)
  .addNode('retrieve', retrieveNode)
  .addNode('triage', triageNode)
  .addNode('decompose', decomposeNode)
  .addNode('tool', toolNode)
  .addNode('generate', answerNode)
  .addNode('emergency', emergencyNode)
  .addNode('decline', declineNode)
  .addEdge(START, 'screen')
  .addConditionalEdges('screen', (state) => (state.safety.status === 'crisis' ? 'emergency' : 'retrieve'), {
    emergency: 'emergency',
    retrieve: 'retrieve',
  })
  .addEdge('retrieve', 'triage')
  .addConditionalEdges('triage', (state) => state.route, {
    decline: 'decline',
    decompose: 'decompose',
    answer: 'tool',
  })
  .addEdge('decompose', 'tool')
  .addEdge('tool', 'generate')
  .addEdge('generate', END)
  .addEdge('emergency', END)
  .addEdge('decline', END);

const app = workflow.compile();

/**
 * Run the agent for one message.
 * @returns {{ route, answer, chunks, structuredFacts, topScore, trace }}
 */
async function runAgent(question, { history = [], profile = {} } = {}) {
  const final = await app.invoke({ question, history, profile });
  return {
    route: final.route || 'unknown',
    answer: final.answer || '',
    chunks: final.chunks || [],
    structuredFacts: final.structuredFacts || [],
    topScore: final.topScore ?? 0,
    trace: final.trace || [],
  };
}

/**
 * Classify a question's route WITHOUT generating an answer (no LLM call).
 * Used by the eval to measure routing accuracy cheaply, so it applies only the
 * keyword safety layer.
 * @returns {{ route, chunks, topScore }}
 */
async function classifyRoute(question) {
  if (isEmergency(question)) return { route: 'emergency', chunks: [], topScore: 0 };
  const chunks = await retrieve(question);
  const { route } = triageNode({ question, chunks });
  return { route, chunks, topScore: chunks[0]?.rerankScore ?? chunks[0]?.score ?? 0 };
}

module.exports = { runAgent, classifyRoute, app };
