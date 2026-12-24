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
  const u = String(userPromptText || "").trim();
  const s = String(stepText || "").trim();

  // Nunca forzar cambio de Modo No Molestar si el usuario solo hizo una pregunta o dijo "no actives..."
  const isUserQuestionOrNegation =
    /[¿?]/.test(u) ||
    /^(?:por\s*qu[eé]|c[oó]mo|cu[aá]ndo|est[aá]|sigue|a[uú]n)\b/i.test(u) ||
    /\bno\s+(?:actives|enciendas|pongas|desactives|apagues)\b/i.test(u);

  const modelClaimedChange =
    /(?:(?:he\s+activado|activ[eé]|activar[eé]|voy\s+a\s+activar|te\s+activo|qued[oó]\s+activ[oa]|he\s+desactivado|desactiv[eé]|desactivar[eé]|quit[eé])\s+(?:el\s+)?modo\s+(?:no\s+molestar|ocupado)|modo\s+(?:no\s+molestar|ocupado)\s+(?:ha\s+sido\s+)?(?:activado|desactivado)\s+(?:exitosamente|correctamente))/i.test(
      s
    );

  const userCommandedChange =
    !isUserQuestionOrNegation &&
    /\b(?:activa|prende|pon|habilita|desactiva|apaga|quita)\b.*\b(?:modo\s+no\s+molestar|no\s+molestar|modo\s+ocupado)\b/i.test(
      u
    );

  if (!modelClaimedChange && !userCommandedChange) return null;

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
    /[¿?]/.test(u) &&
    /\b(?:encendido|prendido|en\s+linea|conectado|activo|online)\b/i.test(uNorm) &&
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

/**
 * Parseo seguro de montos en pesos colombianos (COP):
 * - Soporta "20 mil", "1.500 mil", "50k"
 * - Distingue decimales de 1-2 dígitos (",00" o ".00" como en "$20,000.00") de separadores de miles (".000")
 *   para evitar inflaciones 100x.
 */
function parseColombianAmount(rawAmount) {
  if (typeof rawAmount === "number" && !Number.isNaN(rawAmount)) return Math.round(rawAmount);
  const str = String(rawAmount || "").trim().toLowerCase();
  if (!str) return 0;

  // Caso "1.500 mil" o "20 mil" o "15.5k"
  const milMatch = str.match(/(\d+(?:[.,]\d{3})*(?:[.,]\d{1,2})?)\s*(mil|k)\b/i);
  if (milMatch) {
    let numStr = milMatch[1];
    // Si tiene separador de miles (ej. "1.500"), quitar puntos de miles antes de multiplicar por 1000
    if (/^\d{1,3}(?:\.\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/\./g, "");
    } else {
      numStr = numStr.replace(",", ".");
    }
    const base = parseFloat(numStr);
    if (!Number.isNaN(base)) return Math.round(base * 1000);
  }

  // Quitar símbolos de moneda/espacios conservando dígitos, puntos y comas
  let numToken = str.replace(/[^\d.,]/g, "");
  if (!numToken) return 0;

  // Quitar centavos finales de 1-2 dígitos tras separador decimal (",00" o ".00" en "$20,000.00" o "$15000.50")
  // Sin tocar miles colombianos de 3 dígitos (ej. "20.000" o "1.500.000")
  numToken = numToken
    .replace(/([.,]\d{3})[.,]\d{1,2}$/, "$1")
    .replace(/^(\d+)[.,]\d{1,2}$/, "$1");

  const digits = numToken.replace(/\D/g, "");
  return digits ? parseInt(digits, 10) : 0;
}

/**
 * Guardias anti-alucinación unificadas para finanzas, recordatorios y mensajes (para Groq y Gemini).
 * Devuelve un string de pista de reintento o null si todo es consistente.
 */
function evaluateUnifiedActionRetryHint(userPromptText, stepText, calledTools) {
  const s = String(stepText || "");
  const u = String(userPromptText || "");
  const tools = calledTools || new Set();

  // 1. Finanzas: afirmó guardar gasto/ingreso sin llamar record_finance_transaction
  // (Nunca forzar registro si el usuario solo pidió un cálculo matemático o división de cuenta)
  const isMathOnlyQuery =
    /\b(?:divide|dividir|div[ií]delo|multiplica|suma|resta|cu[aá]nto\s+es|entre\s+\d+|a\s+cu[aá]nto\s+(?:sale|toca)|mitad)\b/i.test(
      u
    ) && !/\b(?:anota|registra|guarda|gast[eé]|pagu[eé]|transfer[ií]|me\s+transfirieron|ingres[oó])\b/i.test(u);
  const claimedFinanceSaved =
    !isMathOnlyQuery &&
    /(he\s+(?:registrado|anotado|guardado).*(?:gasto|ingreso|pago|transferencia|movimiento)|(?:gasto|ingreso|pago)\s+(?:registrado|anotado|guardado))/i.test(
      s
    );
  if (
    claimedFinanceSaved &&
    !tools.has("record_finance_transaction") &&
    !tools.has("get_finances_summary") &&
    !tools.has("delete_or_edit_finance_transaction")
  ) {
    return "[SISTEMA: Afirmaste haber guardado un movimiento financiero pero aún NO has invocado 'record_finance_transaction'. Invócala AHORA MISMO con amount, description y type ('gasto' o 'ingreso').]";
  }

  // 2. Recordatorios: afirmó programar recordatorio con hora explícita sin llamar schedule_whatsapp_message / add_agenda_event
  const isQueryingRoutines = /\b(?:qu[eé]\s+rutinas|hay\s+alg[uú]n\s+recordatorio|lista\s+(?:mis\s+|tus\s+)?rutinas|tareas\s+pendientes)\b/i.test(
    u
  );
  const claimedReminderSet =
    !isQueryingRoutines &&
    /(he\s+programado|qued[oó]\s+programad[oa]|te\s+avisar[eé]\s+a\s+las|recordatorio\s+programado)/i.test(s) &&
    /\b\d{1,2}(:\d{2})?\s*(?:a\.?\s*m\.?|p\.?\s*m\.?|de\s+la\s+(?:ma[ñn]ana|tarde|noche)|hrs?|horas)\b/i.test(s);
  if (
    claimedReminderSet &&
    !tools.has("schedule_whatsapp_message") &&
    !tools.has("add_agenda_event") &&
    !tools.has("get_scheduled_routines") &&
    !tools.has("get_pending_tasks")
  ) {
    return "[SISTEMA: Afirmaste haber programado un recordatorio pero aún NO invocaste 'schedule_whatsapp_message' ni 'add_agenda_event'. Invócala AHORA MISMO para que quede guardado realmente.]";
  }

  // 3. WhatsApp: afirmó haber enviado mensaje a un contacto sin llamar send_whatsapp_message ni start_delegated_conversation
  const claimedWhatsAppSent =
    /(?:he\s+enviado\s+(?:el\s+|un\s+)?mensaje|ya\s+le\s+(?:escrib[ií]|envi[eé]|mand[eé]|avis[eé])|mensaje\s+enviado\s+exitosamente)/i.test(
      s
    ) && !/correo|gmail|email|port[aá]til|equipo/i.test(s);
  if (
    claimedWhatsAppSent &&
    !tools.has("send_whatsapp_message") &&
    !tools.has("start_delegated_conversation") &&
    !tools.has("schedule_whatsapp_message")
  ) {
    return "[SISTEMA: Afirmaste haber enviado un mensaje de WhatsApp pero aún NO has invocado 'send_whatsapp_message'. Invócala AHORA MISMO.]";
  }

  return null;
}

module.exports = {
  stripThinkingBlocks,
  convertGeminiSchemaToJsonSchema,
  buildGroqTools,
  buildNext14DaysCalendar,
  evaluateUnifiedBusyModeGuard,
  evaluateUnifiedLaptopGuard,
  evaluateUnifiedActionRetryHint,
  deduplicateActiveSchedules,
  parseColombianAmount,
  normalizeForMatch,
};
