# SERA — backend

The API and RAG/agent pipeline behind **SERA** (Sexual Education & Relationship
Assistant), an AI sexual-health chatbot. Live at
[ai-sexdoc-backend.onrender.com](https://ai-sexdoc-backend.onrender.com) — paired
with the [frontend](https://github.com/rahulbaweja7/AI-SexDoc-FrontEnd).

This isn't a thin LLM wrapper. It's a retrieval-augmented agent with a measured,
regression-tested evaluation pipeline and a two-layer safety system, because the
domain (sexual health, and the crisis disclosures that come with it) doesn't
tolerate hand-waving.

## Architecture

```
request → triage (LLM) → decline / escalate / decompose → RAG retrieval → tool → stream
                              │                                │
                        safety guardrail (parallel)      Cohere embeddings
                        keyword rule + LLM classifier      + Atlas vector search
```

- **Agent routing** (`agent/graph.js`, LangChain + LangGraph): every question is
  triaged before it touches retrieval — answered normally, declined (out of
  scope), escalated (crisis), or decomposed (multi-part questions).
- **RAG**: Cohere embeddings over a hand-curated knowledge base, MongoDB Atlas
  vector search for retrieval.
- **Generation**: Groq (Llama 3.1 70B for answers, 8B for the safety
  classifier), called through the OpenAI SDK pointed at Groq's compatible
  endpoint.
- **Safety guardrail** (`agent/guardrail.js`) — two independent layers: a fast
  keyword rule, plus an LLM classifier for crisis intent that doesn't use
  obvious keywords ("i don't want to be here anymore"). Runs in parallel with
  retrieval so it adds no latency. Fails open — a classifier hiccup never takes
  the chat down. Routes to the right resource by type (988 for self-harm, a DV
  hotline for abuse, 911 for medical).
- **Observability** (`utils/trace.js`, `routes/stats.js`, `/dashboard.html`):
  every `/ask` request is traced — route, sources, tokens, per-stage latency,
  cost, guardrail outcome — with a live dashboard. No question or answer text
  is ever stored, only routing/performance metadata, with a 30-day TTL.

## Measured results

This pipeline went through five audited upgrade phases (`UPGRADE_LOG.md`), each
graded against a 40-question golden set and an 18-case safety set, not
eyeballed:

| Metric | Before | Now |
|---|---|---|
| Retrieval recall | 0% (vector index was silently broken) | 98.6% |
| Retrieval precision | 38% | 90% |
| Faithfulness (answers backed by sources) | 92.8% | 94.1% |
| Agent routing accuracy | n/a | 97.5% |
| Safety routing (decline + emergency) | n/a | 100% |
| Crisis-detection recall (indirect phrasing) | 25% | 100% |

CI enforces a **safety gate**: `eval/runSafety.js --gate` fails the build if
crisis-detection recall drops below 90% or the benign false-positive rate
exceeds 15%.

## Stack

| Layer | Choice |
|---|---|
| Runtime | Node.js, Express |
| Agent | LangChain + LangGraph |
| LLM | Groq (Llama 3.1 70B / 8B) |
| Embeddings + retrieval | Cohere, MongoDB Atlas vector search |
| Auth | Google OAuth (ID token / access token verification) + JWT |
| Storage | MongoDB (sessions, feedback, traces) |
| Rate limiting | `express-rate-limit`, per-route (auth/chat/tts limiters) |
| Tests | Jest + Supertest (unit, integration, RAG) |
| CI | GitHub Actions — tests + safety gate on every push/PR to `main` |
| Deploy | Render (auto-deploy from `main`) |

## API

| Route | What |
|---|---|
| `POST /ask` | Main chat endpoint — streams the agent's answer, includes routing/escalation |
| `POST /agent` | Non-streaming JSON version of the same graph (used by evals + API consumers) |
| `POST /auth/google` | Google sign-in — accepts an ID token or an access token + userinfo |
| `GET/POST /sessions` | Conversation session management (JWT-authenticated) |
| `POST /feedback` | Thumbs up/down on a response |
| `POST /tts` | Text-to-speech via ElevenLabs (optional — disabled without an API key) |
| `GET /stats` | Aggregated usage/cost/latency metrics (backs `/dashboard.html`) |
| `GET /health` | Health check |

All chat/auth/TTS routes are rate-limited per-route.

## Running locally

Requires Node.js. MongoDB and TTS are optional — the server degrades
gracefully without them.

```bash
git clone https://github.com/rahulbaweja7/Ai-SexDoc-BackEnd.git
cd Ai-SexDoc-BackEnd
npm install
cp .env.example .env   # at minimum: JWT_SECRET, GROQ_API_KEY, COHERE_API_KEY
npm run dev
```

The server refuses to start without `JWT_SECRET` set (no insecure default).

## Testing & evaluation

```bash
npm test                # unit + integration (Jest + Supertest)
npm run test:rag        # RAG-specific tests

npm run eval:baseline   # deterministic retrieval/latency/cost baseline
npm run eval            # LLM-as-judge: faithfulness + relevance
npm run eval:agent      # routing accuracy (no LLM calls, free)
npm run eval:safety     # crisis-detection recall + false-positive rate
```

Raw eval results are written to `eval/runs/`. See `eval/README.md` and
`UPGRADE_LOG.md` for the full methodology and phase-by-phase history.

## License

ISC
