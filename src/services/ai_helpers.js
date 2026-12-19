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

function normalizeForMatch(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Guardia anti-alucinación UNIFICADA (Gemini y Groq) para órdenes al portátil (execute_on_laptop).
 * Evita que el modelo responda "he enviado la orden de bloquear el equipo" sin invocar la herramienta.
 * - Para acciones seguras no destructivas (bloquear, captura, música, volumen, batería) retorna `{ autoExecute }`.
 * - Para acciones de energía destructivas (apagar, reiniciar, suspender) nunca auto-ejecuta; retorna `{ needsRetry: true }`.
 */
function evaluateUnifiedLaptopGuard(userPromptText, stepText, calledTools) {
  if (calledTools && calledTools.has("execute_on_laptop")) return null;
  const u = String(userPromptText || "");
  const s = String(stepText || "");
  const uNorm = normalizeForMatch(u);
  const sNorm = normalizeForMatch(s);

  // No interferir si solo consultó si el portátil está encendido / en línea
  if (
    calledTools &&
    calledTools.has("check_laptop_status") &&
    !/(bloquea|captura|screenshot|pausa|reanuda|volumen|bateria|apaga|reinicia|suspende)/i.test(uNorm)
  ) {
    return null;
  }

  const claimedLaptopAction =
    /(?:orden.*(?:enviada|encolada).*portatil|he\s+enviado.*(?:orden|instruccion|comando).*(?:portatil|computador|equipo|pc|desk)|ya\s+mande.*(?:portatil|equipo)|el\s+sistema\s+deberia\s+estar\s+bloqueado|bloqueado\s+en\s+este\s+preciso\s+momento|captura\s+de\s+pantalla.*(?:enviada|solicitada))/i.test(
      sNorm
    );

  // Detectar acción directa segura en el mensaje del usuario
  let safeCommand = null;
  if (/\b(?:bloquea|bloquear|lock)\b.*\b(?:equipo|portatil|pc|computador|pantalla|windows)\b/i.test(uNorm)) {
    safeCommand = "bloquea el equipo";
  } else if (/\b(?:toma|haz|saca|envia|manda)\b.*\b(?:captura|screenshot|pantallazo)\b/i.test(uNorm)) {
    safeCommand = "toma una captura de pantalla";
  } else if (/\b(?:pausa|deten|para)\b.*\b(?:musica|cancion|reproduccion|spotify|youtube)\b/i.test(uNorm)) {
    safeCommand = "pausa la música";
  } else if (/\b(?:reanuda|continua|pon|sigue)\b.*\b(?:musica|cancion|reproduccion)\b/i.test(uNorm)) {
    safeCommand = "reanuda la música";
  } else if (/\b(?:sube|subir|aumenta)\b.*\b(?:volumen)\b/i.test(uNorm)) {
    safeCommand = u.trim();
  } else if (/\b(?:baja|bajar|disminuye|silencia|mutea)\b.*\b(?:volumen|sonido|audio)\b/i.test(uNorm)) {
    safeCommand = u.trim();
  } else if (/\b(?:bateria|cpu|ram)\b.*\b(?:portatil|pc|equipo|computador)\b/i.test(uNorm)) {
    safeCommand = "revisa la batería y el estado del sistema";
  }

  const isPowerCommand = /\b(?:apaga|apagar|reinicia|reiniciar|suspende|suspender|hiberna)\b.*\b(?:equipo|portatil|pc|computador)\b/i.test(
    uNorm
  );

  if (safeCommand && (claimedLaptopAction || /^(?:oye\s+)?lila[,:\s]+/i.test(uNorm) || safeCommand === "bloquea el equipo")) {
    return {
      autoExecute: {
        name: "execute_on_laptop",
        args: { command: safeCommand },
      },
    };
  }

  if (claimedLaptopAction && !isPowerCommand) {
    return {
      needsRetry: true,
      hint: "[SISTEMA: Afirmaste haber enviado una orden al portátil pero aún NO has invocado 'execute_on_laptop'. Invoca 'execute_on_laptop' AHORA MISMO con el comando exacto.]",
    };
  }

  if (claimedLaptopAction && isPowerCommand) {
    return {
      needsRetry: true,
      hint: "[SISTEMA: Afirmaste haber enviado una orden de energía al portátil sin invocar 'execute_on_laptop'. Si el Señor Carlos ya confirmó explícitamente, invoca 'execute_on_laptop' con confirmed: true; si no, pide confirmación antes de afirmar que se ejecutó.]",
    };
  }

  return null;
}

/**
 * Detecta y (opcionalmente) desactiva rutinas activas duplicadas.
 * - Si `keywordFilter` viene vacío: agrupa por destino + hora + fecha + mensaje normalizado idéntico.
 * - Si `keywordFilter` tiene valor (ej. "spotify"): agrupa todas las rutinas activas que mencionen esa palabra
 *   en el mismo destino y hora, conservando la más descriptiva y desactivando las demás.
 */
function deduplicateActiveSchedules(schedulesList, keywordFilter = "", dryRun = false) {
  const list = Array.isArray(schedulesList) ? schedulesList : [];
  const normKeyword = normalizeForMatch(keywordFilter);
  const groups = new Map();

  for (const s of list) {
    if (!s || !s.active || s.parentEventId) continue;
    const targetKey = normalizeForMatch(s.target || "lila_group");
    const timeKey = String(s.time || "").trim();
    const dateKey = String(s.specificDate || "").trim();
    const msgKey = normalizeForMatch(s.message || "");

    if (normKeyword) {
      const hay = `${msgKey} ${normalizeForMatch(s.contactName || "")} ${targetKey}`;
      if (!hay.includes(normKeyword)) continue;
      // Al deduplicar por tema explícito (ej. "spotify"), agrupar por destino + hora
      const k = `${targetKey}|${timeKey}|kw:${normKeyword}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    } else {
      const k = `${targetKey}|${timeKey}|${dateKey}|${msgKey}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }
  }

  const removed = [];
  const kept = [];

  for (const items of groups.values()) {
    if (items.length <= 1) continue;
    // Conservar la rutina más descriptiva (mensaje más largo) y desactivar el resto
    const sorted = [...items].sort((a, b) => String(b.message || "").length - String(a.message || "").length);
    kept.push(sorted[0]);
    for (let i = 1; i < sorted.length; i++) {
      if (!dryRun) {
        sorted[i].active = false;
      }
      removed.push(sorted[i]);
    }
  }

  return {
    removedCount: removed.length,
    removedIds: removed.map((r) => r.id).filter(Boolean),
    keptIds: kept.map((k) => k.id).filter(Boolean),
  };
}

module.exports = {
  stripThinkingBlocks,
  convertGeminiSchemaToJsonSchema,
  buildGroqTools,
  buildNext14DaysCalendar,
  evaluateUnifiedBusyModeGuard,
  evaluateUnifiedLaptopGuard,
  deduplicateActiveSchedules,
  normalizeForMatch,
};
