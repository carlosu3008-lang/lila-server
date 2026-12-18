/**
 * Helpers compartidos de IA para LILA Cloud:
 * - Traducción en caché de esquemas Gemini -> OpenAI/Groq.
 * - Limpieza de bloques <think>/<thought>.
 * - Calendario exacto de los próximos 14 días.
 * - Guardias anti-alucinación UNIFICADAS para Gemini Y Groq (incluyendo Modo No Molestar).
 */

function stripThinkingBlocks(text) {
  return String(text || "")
    .replace(/<(?:think|thought|reasoning)>[\s\S]*?<\/(?:think|thought|reasoning)>/gi, "")
    .trim();
}

function convertGeminiSchemaToJsonSchema(schema) {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  const out = {};
  if (schema.type) out.type = String(schema.type).toLowerCase();
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (schema.properties && typeof schema.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = convertGeminiSchemaToJsonSchema(v);
    }
  }
  if (schema.items) out.items = convertGeminiSchemaToJsonSchema(schema.items);
  if (Array.isArray(schema.required)) out.required = schema.required;
  return out;
}

function buildGroqTools(declarations) {
  return (Array.isArray(declarations) ? declarations : []).map((decl) => ({
    type: "function",
    function: {
      name: decl.name,
      description: decl.description || "",
      parameters: convertGeminiSchemaToJsonSchema(decl.parameters || { type: "OBJECT", properties: {} }),
    },
  }));
}

function buildNext14DaysCalendar(dateStr) {
  const daysEs = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
  const base = new Date(`${dateStr}T12:00:00-05:00`);
  const arr = [];
  for (let d = 0; d < 14; d++) {
    const dt = new Date(base.getTime() + d * 86400000);
    const iso = dt.toISOString().slice(0, 10);
    arr.push(`${daysEs[dt.getUTCDay()]} ${iso}`);
  }
  return arr.join(", ");
}

/**
 * Evalúa guardias anti-alucinación de forma UNIFICADA para Gemini y Groq.
 * Si el modelo afirmó haber activado/desactivado el Modo No Molestar sin llamar a `set_busy_mode`,
 * retorna `{ autoExecute: { name: "set_busy_mode", args } }` para aplicarlo de verdad de inmediato.
 */
function evaluateUnifiedBusyModeGuard(userPromptText, stepText, calledTools) {
  if (calledTools && calledTools.has("set_busy_mode")) return null;
  const u = String(userPromptText || "");
  const s = String(stepText || "");

  const claimedBusyMode =
    /(?:modo\s+(?:no\s+molestar|ocupado).*(?:activad[oa]|desactivad[oa]|encendid[oa]|apagad[oa]|list[oa]|habilitad[oa])|(?:he\s+activado|activ[eé]|activar[eé]|voy\s+a\s+activar|te\s+activo|qued[oó]\s+activ[oa]|pongo|he\s+desactivado|desactiv[eé]|desactivar[eé]|quit[eé])\s+(?:el\s+)?modo\s+(?:no\s+molestar|ocupado))/i.test(
      s
    ) ||
    /\b(?:activa|prende|pon|habilita|desactiva|apaga|quita)\b.*\b(?:modo\s+no\s+molestar|no\s+molestar|modo\s+ocupado)\b/i.test(
      u
    );

  if (!claimedBusyMode) return null;

  const wantsOff =
    /\b(?:desactiva|apaga|quita|termina|sal\s+de|cancela|he\s+desactivado|desactiv[eé])\b/i.test(`${u} ${s}`);

  // Inferir motivo natural ("en el gym", "durmiendo", "en clase", etc.)
  let reason = "en modo no molestar";
  if (/\b(?:gym|gimnasio|entrenar|entrenando)\b/i.test(u)) reason = "entrenando en el gimnasio";
  else if (/\b(?:dormir|acostar|descansar|siesta)\b/i.test(u)) reason = "descansando";
  else if (/\b(?:clase|universidad|parcial|examen|estudiando)\b/i.test(u)) reason = "en clase / estudiando";
  else if (/\b(?:reuni[oó]n|ocupado)\b/i.test(u)) reason = "ocupado en una reunión";

  // Inferir duración opcional ("por 2 horas", "por 30 minutos")
  let durationMinutes = 0;
  const mHr = u.match(/\b(\d+(?:[.,]\d+)?)\s*(?:h|hr|hrs|hora|horas)\b/i);
  const mMin = u.match(/\b(\d+)\s*(?:m|min|mins|minuto|minutos)\b/i);
  if (mHr) durationMinutes = Math.round(parseFloat(mHr[1].replace(",", ".")) * 60);
  else if (mMin) durationMinutes = parseInt(mMin[1], 10);

  return {
    name: "set_busy_mode",
    args: {
      active: !wantsOff,
      reason,
      ...(durationMinutes > 0 ? { durationMinutes } : {}),
    },
  };
}

module.exports = {
  stripThinkingBlocks,
  convertGeminiSchemaToJsonSchema,
  buildGroqTools,
  buildNext14DaysCalendar,
  evaluateUnifiedBusyModeGuard,
};
