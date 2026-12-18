/**
 * Constantes globales de modelos, cuotas y límites de memoria para LILA Cloud.
 * Diseñado para mantenerse holgado dentro de los 512 MB RAM de Render y MongoDB Atlas Free.
 */

const GEMINI_TEXT_MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
];

const GEMINI_MEDIA_MODELS = [
  "gemini-2.5-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
];

const GROQ_TOOL_MODELS = [
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
];

const LIMITS = {
  MAX_HISTORY_CHATS_IN_RAM: 18,
  MAX_HISTORY_TURNS_PER_CHAT: 8,
  MAX_HISTORY_CHARS_PER_MSG: 600,
  MAX_EMAIL_BODY_CHARS: 1000,
  DESK_COMMAND_TTL_MS: 15 * 60 * 1000,
  MONGO_VOLATILE_TTL_SECONDS: 24 * 60 * 60,
  MAX_UNIFIED_MEMORIES: 200,
};

module.exports = {
  GEMINI_TEXT_MODELS,
  GEMINI_MEDIA_MODELS,
  GROQ_TOOL_MODELS,
  LIMITS,
};
