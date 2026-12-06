/**
 * Parses the JSON body shared by /ask and /agent.
 * Returns { error } for a malformed body, otherwise the normalized request.
 */

const MAX_MESSAGE_CHARS = 4000;
const MAX_HISTORY_ENTRIES = 1000;
const HISTORY_TURNS_USED = 20;
const PROFILE_FIELDS = ['name', 'identity', 'age', 'topic'];
const MAX_PROFILE_FIELD_CHARS = 100;

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseChatRequest(body) {
  const { userMessage, history = [], profile = {} } = isPlainObject(body) ? body : {};

  if (typeof userMessage !== 'string' || !userMessage.trim()) return { error: 'userMessage is required' };
  if (userMessage.length > MAX_MESSAGE_CHARS) return { error: `userMessage must be at most ${MAX_MESSAGE_CHARS} characters` };

  if (!Array.isArray(history) || history.length > MAX_HISTORY_ENTRIES) return { error: 'history must be an array of messages' };
  const turns = history.slice(-HISTORY_TURNS_USED);
  if (!turns.every((m) => isPlainObject(m) && typeof m.content === 'string')) {
    return { error: 'each history entry needs string content' };
  }

  if (profile !== null && !isPlainObject(profile)) return { error: 'profile must be an object' };
  const cleanProfile = {};
  for (const field of PROFILE_FIELDS) {
    const value = profile?.[field];
    if (typeof value === 'string' && value.trim()) cleanProfile[field] = value.slice(0, MAX_PROFILE_FIELD_CHARS);
  }

  return {
    userMessage,
    priorMessages: turns.map((m) => ({ role: m.sender === 'You' ? 'user' : 'assistant', content: m.content })),
    profile: cleanProfile,
  };
}

/** The user's own earlier messages, oldest first — context for the safety check. */
const earlierUserMessages = (priorMessages) => priorMessages.filter((m) => m.role === 'user').map((m) => m.content);

module.exports = { parseChatRequest, earlierUserMessages };
