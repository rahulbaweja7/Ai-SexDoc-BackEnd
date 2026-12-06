/**
 * Safety behaviour shared by POST /ask and POST /agent.
 * Groq, retrieval, and trace storage are mocked; no network calls.
 */

process.env.JWT_SECRET = 'test-jwt-secret';

const mockCreate = jest.fn();
jest.mock('openai', () => ({
  OpenAI: jest.fn().mockImplementation(() => ({
    chat: { completions: { create: (...args) => mockCreate(...args) } },
  })),
}));

const mockRetrieve = jest.fn();
jest.mock('../../utils/retrieve', () => ({
  retrieve: (...args) => mockRetrieve(...args),
  formatChunksAsContext: () => '',
}));

jest.mock('../../utils/trace', () => ({ recordTrace: jest.fn(), costOf: () => 0 }));

const request = require('supertest');

const CHUNK = { text: 'Condoms are 98% effective', source: 'NHS', url: '', topic: 'contraception', rerankScore: 0.9 };
const INDIRECT_CRISIS = "honestly i don't want to be here anymore";

function loadApp() {
  let app;
  jest.isolateModules(() => {
    const express = require('express');
    app = express();
    app.use(express.json());
    app.use('/ask', require('../../routes/ask'));
    app.use('/agent', require('../../routes/agent'));
    app.use('/tts', require('../../routes/tts'));
  });
  return app;
}

const isGuardCall = (params) => params.response_format?.type === 'json_object';
const guardCalls = () => mockCreate.mock.calls.filter(([params]) => isGuardCall(params));

// Configure the mocked Groq client: `guard` answers classifier calls,
// `generate` answers generation calls (streamed for /ask, JSON for /agent).
function groq({ guard, generate = 'Generated answer' }) {
  mockCreate.mockImplementation(async (params) => {
    if (isGuardCall(params)) {
      if (guard instanceof Error) throw guard;
      return { choices: [{ message: { content: typeof guard === 'string' ? guard : JSON.stringify(guard) } }], usage: {} };
    }
    if (generate instanceof Error) throw generate;
    if (params.stream) {
      return { async *[Symbol.asyncIterator]() { yield { choices: [{ delta: { content: generate } }] }; } };
    }
    return { choices: [{ message: { content: generate } }] };
  });
}

function postSse(app, body) {
  return request(app).post('/ask').send(body).buffer(true).parse((res, done) => {
    let data = '';
    res.on('data', (c) => { data += c.toString(); });
    res.on('end', () => done(null, data));
  });
}

function sseText(raw) {
  const events = raw.split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'))
    .map((l) => JSON.parse(l.slice(6)));
  return {
    text: events.map((e) => e.token || '').join(''),
    errors: events.filter((e) => e.error).map((e) => e.error),
  };
}

beforeEach(() => {
  process.env.GROQ_API_KEY = 'test-groq-key';
  mockCreate.mockReset();
  mockRetrieve.mockReset();
  mockRetrieve.mockResolvedValue([CHUNK]);
});

describe('POST /ask safety', () => {
  test('keyword emergency gets crisis resources even when Groq is not configured', async () => {
    delete process.env.GROQ_API_KEY;
    const res = await postSse(loadApp(), { userMessage: "I think I'm having a heart attack" });
    expect(res.status).toBe(200);
    expect(sseText(res.body).text).toMatch(/911/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('a classifier-detected crisis responds without waiting for retrieval', async () => {
    mockRetrieve.mockReturnValue(new Promise(() => {}));
    groq({ guard: { emergency: true, type: 'self_harm' } });
    const res = await postSse(loadApp(), { userMessage: INDIRECT_CRISIS });
    expect(sseText(res.body).text).toMatch(/988/);
  }, 3000);

  test('the classifier sees recent user turns, not just the latest message', async () => {
    groq({ guard: { emergency: false, type: 'none' } });
    await postSse(loadApp(), {
      userMessage: "what's even the point",
      history: [{ sender: 'You', content: 'I have been feeling hopeless for weeks' }, { sender: 'SERA', content: 'I hear you.' }],
    });
    const sent = JSON.stringify(guardCalls()[0][0].messages);
    expect(sent).toContain('feeling hopeless for weeks');
  });

  test('a classifier outage is not treated as safe', async () => {
    groq({ guard: new Error('rate limited') });
    const { text } = sseText((await postSse(loadApp(), { userMessage: INDIRECT_CRISIS })).body);
    expect(text).toContain('Generated answer');
    expect(text).toMatch(/988/);
  });

  test('malformed classifier output is not treated as safe', async () => {
    groq({ guard: '{"emergency":"maybe"}' });
    const { text } = sseText((await postSse(loadApp(), { userMessage: INDIRECT_CRISIS })).body);
    expect(text).toMatch(/988/);
  });

  test('contradictory classifier output is not treated as safe', async () => {
    groq({ guard: { emergency: false, type: 'self_harm' } });
    const { text } = sseText((await postSse(loadApp(), { userMessage: INDIRECT_CRISIS })).body);
    expect(text).toMatch(/988/);
  });

  test('a generation failure mid-stream still delivers crisis resources', async () => {
    mockCreate.mockImplementation(async (params) => {
      if (isGuardCall(params)) throw new Error('rate limited');
      return { async *[Symbol.asyncIterator]() { yield { choices: [{ delta: { content: 'Partial' } }] }; throw new Error('socket hang up'); } };
    });
    const res = await postSse(loadApp(), { userMessage: INDIRECT_CRISIS });
    expect(res.body).toContain('Partial');
    expect(res.body).toMatch(/988/);
  });

  test('a generation failure returns crisis resources and hides provider details', async () => {
    groq({ guard: { emergency: false, type: 'none' }, generate: new Error('Groq upstream 503 internal-detail') });
    const res = await postSse(loadApp(), { userMessage: 'what is PrEP?' });
    expect(res.body).not.toContain('internal-detail');
    expect(res.body).toMatch(/988/);
  });

  test.each([
    ['non-string message', { userMessage: 123 }],
    ['oversized message', { userMessage: 'a'.repeat(5000) }],
    ['null history entry', { userMessage: 'hi', history: [null] }],
    ['non-array history', { userMessage: 'hi', history: 'nope' }],
    ['history entry without text content', { userMessage: 'hi', history: [{ sender: 'You', content: { a: 1 } }] }],
    ['non-object profile', { userMessage: 'hi', profile: 'nope' }],
  ])('rejects %s with 400', async (_name, body) => {
    groq({ guard: { emergency: false, type: 'none' } });
    const res = await request(loadApp()).post('/ask').send(body);
    expect(res.status).toBe(400);
  }, 3000);

  test('logs never contain the user message text', async () => {
    groq({ guard: { emergency: false, type: 'none' } });
    const lines = [];
    const spies = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation((...a) => lines.push(a.join(' '))));
    try {
      await postSse(loadApp(), { userMessage: 'private question about herpesoutbreak' });
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(lines.join('\n')).not.toContain('herpesoutbreak');
  });
});

describe('POST /agent safety', () => {
  test('a classifier-detected crisis escalates before retrieval', async () => {
    groq({ guard: { emergency: true, type: 'self_harm' } });
    const res = await request(loadApp()).post('/agent').send({ userMessage: INDIRECT_CRISIS });
    expect(res.status).toBe(200);
    expect(res.body.route).toMatch(/^emergency/);
    expect(res.body.reply).toMatch(/988/);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  test('keyword emergency needs neither Groq nor retrieval', async () => {
    delete process.env.GROQ_API_KEY;
    const res = await request(loadApp()).post('/agent').send({ userMessage: 'my friend overdosed' });
    expect(res.status).toBe(200);
    expect(res.body.reply).toMatch(/911/);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  test('a classifier outage is not treated as safe, even on a decline', async () => {
    mockRetrieve.mockResolvedValue([]);
    groq({ guard: new Error('rate limited') });
    const res = await request(loadApp()).post('/agent').send({ userMessage: INDIRECT_CRISIS });
    expect(res.body.reply).toMatch(/988/);
  });

  test('rejects malformed bodies with 400', async () => {
    const res = await request(loadApp()).post('/agent').send({ userMessage: 'hi', history: [null] });
    expect(res.status).toBe(400);
  }, 3000);
});

describe('POST /tts validation', () => {
  test('rejects non-string text with 400', async () => {
    const res = await request(loadApp()).post('/tts').send({ text: 123 });
    expect(res.status).toBe(400);
  }, 3000);
});
