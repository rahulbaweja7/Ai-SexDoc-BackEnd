# SERA — backend

The API and RAG/agent pipeline behind **SERA** (Sexual Education & Relationship
Assistant), an AI sexual-health chatbot. Live at
[ai-sexdoc-backend.onrender.com](https://ai-sexdoc-backend.onrender.com) — paired
with the [frontend](https://github.com/rahulbaweja7/SERA).

This isn't a thin LLM wrapper. It's a retrieval-augmented agent with a measured,
regression-tested evaluation pipeline and a two-layer safety system, because the
domain (sexual health, and the crisis disclosures that come with it) doesn't
tolerate hand-waving.

## Architecture

```
request → safety check ─ crisis → hotline reply
               │
               └→ RAG retrieval → fact tool → LLM answer
                  (Cohere embeddings + rerank, Atlas vector search)
```

- **Two entry points, one safety check.** `POST /ask` streams its answer from a
  hand-written pipeline (`routes/ask.js`). `POST /agent` runs a LangGraph.js
  graph (`agent/graph.js`) that screens, retrieves, then routes by rules:
  answer, decline (out of scope), or decompose (multi-part questions).
- **RAG**: Cohere embeddings over a hand-curated knowledge base, MongoDB Atlas
  vector search, and Cohere reranking.
- **Generation**: Groq (`openai/gpt-oss-120b` for answers, `openai/gpt-oss-20b`
  for the safety classifier), called through the OpenAI SDK pointed at Groq's
  compatible endpoint. Models are set in `agent/models.js`.
- **Safety check** (`agent/guardrail.js`): a keyword rule that needs no
  provider, then an LLM classifier for crisis intent without obvious keywords
  ("i don't want to be here anymore"). A classifier failure is never treated as
  safe: the reply carries crisis resources. Crisis replies are routed by type
  (988 for self-harm, a DV hotline for abuse, 911 for medical).
- **Observability** (`utils/trace.js`, `routes/stats.js`, `/dashboard.html`):
  `/ask` requests are traced (route, sources, tokens, per-stage latency, cost,
  guardrail outcome) with a live dashboard. Traces hold no question or answer
  text and expire after 30 days. Saved sessions and feedback do store text.

## Measured results

This pipeline went through five audited upgrade phases (`UPGRADE_LOG.md`), each
graded against a 40-question golden set and an 18-case safety set, not
eyeballed. The figures below were measured on the Llama models SERA used until
Groq retired them. Only the safety set has been re-run on the current models
(12/12 emergencies detected, 0/6 benign questions flagged).

| Metric | Before | After upgrades |
|---|---|---|
| Retrieval recall | 0% (vector index was silently broken) | 98.6% |
| Retrieval precision | 38% | 90% |
| Faithfulness (answers backed by sources) | 92.8% | 94.1% |
| Agent routing accuracy | n/a | 97.5% |
| Safety routing (decline + emergency) | n/a | 100% |
| Crisis-detection recall (indirect phrasing) | 25% | 100% |

CI has a **safety gate** on pushes to `main`: `eval/runSafety.js --gate` fails
if crisis-detection recall drops below 90%, the benign false-positive rate
exceeds 15%, or any classifier call fails. It needs a `GROQ_API_KEY` repository
secret. If the secret is missing, the job fails with setup instructions instead
of skipping the check. The offline unit and integration tests still run on
pull requests without provider credentials.

## Stack

| Layer | Choice |
|---|---|
| Runtime | Node.js 22+, Express |
| Agent | LangChain + LangGraph |
| LLM | Groq (gpt-oss 120B / 20B) |
| Embeddings + retrieval | Cohere, MongoDB Atlas vector search |
| Auth | Google OAuth (ID token / access token verification) + JWT |
| Storage | MongoDB (sessions, feedback, traces) |
| Rate limiting | `express-rate-limit`, per-route (auth/chat/tts limiters) |
| Tests | Jest + Supertest (unit, integration, RAG) |
| CI | GitHub Actions: tests on pushes and PRs to `main`, safety gate on pushes |
| Deploy | Render |

## API

| Route | What |
|---|---|
| `POST /ask` | Main chat endpoint: streams the answer, with crisis escalation |
| `POST /agent` | Non-streaming JSON answer from the LangGraph agent |
| `POST /auth/google` | Google sign-in — accepts an ID token or an access token + userinfo |
| `GET/POST /sessions` | Conversation session management (JWT-authenticated) |
| `POST /feedback` | Thumbs up/down on a response |
| `POST /tts` | Text-to-speech via ElevenLabs (optional — disabled without an API key) |
| `GET /stats` | Aggregated usage/cost/latency metrics (backs `/dashboard.html`) |
| `GET /health` | Health check |

All chat/auth/TTS routes are rate-limited per-route.

## Running locally

Requires Node.js 22 or newer. MongoDB and TTS are optional — the server degrades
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
