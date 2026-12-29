const express = require("express");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  downloadMediaMessage,
} = require("@whiskeysockets/baileys");
const QRCode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const {
  GEMINI_TEXT_MODELS,
  GEMINI_MEDIA_MODELS,
  GROQ_TOOL_MODELS,
  LIMITS,
} = require("./src/config/constants");
const {
  stripThinkingBlocks,
  buildGroqTools,
  buildNext14DaysCalendar,
  evaluateUnifiedBusyModeGuard,
  evaluateUnifiedLaptopGuard,
  evaluateUnifiedActionRetryHint,
  deduplicateActiveSchedules,
  parseColombianAmount,
  normalizeForMatch,
} = require("./src/services/ai_helpers");
const { extractCleanEmailBody } = require("./src/services/email_parser");
const { registerUnifiedApiRoutes } = require("./src/routes/unified_api");
const { registerMobileApiV1Routes } = require("./src/routes/mobile_api_v1");

const app = express();
app.use(express.json({ limit: "8mb" }));

const PORT = process.env.PORT || 3001;
const LILA_SECRET_KEY = (process.env.LILA_SECRET_KEY || "lila_secret_2026").trim();
let GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
let GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
let OWNER_PHONE = (process.env.OWNER_PHONE || "").replace(/\D/g, "");
let MOM_LID_JID = process.env.MOM_LID_JID || "";
let MOM_PHONE_DIGITS = process.env.MOM_PHONE_DIGITS || "";
let TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
let OPENWEATHER_API_KEY = (process.env.OPENWEATHER_API_KEY || "").trim();

const silentLogger = pino({ level: "silent" });

// Helper HTTP con timeout estricto (evita conexiones TCP colgadas que congelan Telegram/Gemini o consumen RAM en Render)
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const opts = { ...options };
  if (!opts.signal && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    opts.signal = AbortSignal.timeout(timeoutMs);
  }
  return await fetch(url, opts);
}

// --- CONEXIÓN PERMANENTE CON MONGODB ATLAS ---
let MongoClient = null;
try {
  MongoClient = require("mongodb").MongoClient;
} catch (_) {
  MongoClient = null;
}

const MONGODB_URI = (process.env.MONGODB_URI || "").trim();

let mongoClient = null;
let mongoDb = null;
let isMongoConnected = false;

async function ensureMongoTtlIndexes() {
  if (!isMongoConnected || !mongoDb) return;
  try {
    // Auto-limpieza en MongoDB Atlas para no llenar jamás los 512 MB gratuitos ni el ancho de banda
    await mongoDb.collection("chat_logs").createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 }).catch(() => {});
    await mongoDb.collection("sent_messages_cache").createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 }).catch(() => {});
    await mongoDb.collection("chat_history_cache").createIndex({ updatedAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 }).catch(() => {});
    await mongoDb.collection("delegated_chats_cache").createIndex({ updatedAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 }).catch(() => {});
  } catch (_) {}
}

async function hydrateVolatileStateFromMongo() {
  if (!isMongoConnected || !mongoDb) return;
  try {
    // Cargar una sola vez al arranque (0 polling posterior para ahorrar ancho de banda en Atlas/Render)
    const histDocs = await mongoDb.collection("chat_history_cache").find({}).sort({ updatedAt: -1 }).limit(18).toArray();
    for (const doc of histDocs) {
      if (doc && doc.jid && Array.isArray(doc.messages) && !chatHistoryByJid.has(doc.jid)) {
        chatHistoryByJid.set(doc.jid, doc.messages.slice(-10));
      }
    }
    const delDocs = await mongoDb.collection("delegated_chats_cache").find({}).limit(20).toArray();
    const now = Date.now();
    for (const doc of delDocs) {
      if (doc && doc.jid && doc.data && (!doc.data.expiresAt || doc.data.expiresAt > now)) {
        activeDelegatedChats.set(doc.jid, doc.data);
      }
    }
    if (histDocs.length > 0 || delDocs.length > 0) {
      console.log(`[LILA] 🍃 Restaurados desde MongoDB: ${histDocs.length} historiales y ${delDocs.length} delegaciones activas.`);
    }
  } catch (err) {
    console.warn("[LILA] Aviso hidratando caché volátil desde MongoDB:", err.message);
  }
}

async function persistChatHistoryToMongo(jid, historyArr) {
  if (!isMongoConnected || !mongoDb || !jid || jid === "routine") return;
  try {
    const compact = (Array.isArray(historyArr) ? historyArr : [])
      .slice(-8)
      .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", text: String(m.text || "").slice(0, 600) }));
    await mongoDb.collection("chat_history_cache").updateOne(
      { jid: String(jid) },
      { $set: { jid: String(jid), messages: compact, updatedAt: new Date() } },
      { upsert: true }
    );
  } catch (_) {}
}

async function persistDelegatedChatToMongo(jid, dataObj) {
  if (!isMongoConnected || !mongoDb || !jid) return;
  try {
    if (!dataObj) {
      await mongoDb.collection("delegated_chats_cache").deleteOne({ jid: String(jid) });
      return;
    }
    await mongoDb.collection("delegated_chats_cache").updateOne(
      { jid: String(jid) },
      { $set: { jid: String(jid), data: dataObj, updatedAt: new Date() } },
      { upsert: true }
    );
  } catch (_) {}
}

async function initMongo() {
  if (!MongoClient || !MONGODB_URI) return;
  try {
    if (mongoClient) {
      try {
        await mongoClient.close();
      } catch (_) {}
      mongoClient = null;
    }
    mongoClient = new MongoClient(MONGODB_URI, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 12000,
      maxPoolSize: 5,
    });
    await mongoClient.connect();
    mongoDb = mongoClient.db("lila");
    isMongoConnected = true;
    await ensureMongoTtlIndexes();
    setTimeout(() => { hydrateVolatileStateFromMongo().catch(() => {}); }, 500);
    console.log("[LILA] 🍃 Conectado exitosamente a MongoDB Atlas (Base de datos: lila, TTL activo)");
  } catch (err) {
    console.error("[LILA] ⚠️ Error conectando a MongoDB Atlas:", err.message);
    isMongoConnected = false;
  }
}

// Estado y telemetría de WhatsApp en memoria
let sock = null;
let latestQrDataUrl = null;
let connectionStatus = "initializing"; // initializing | qr_ready | connected | disconnected
let connectedNumber = null;
let lastDisconnectCode = null;
let lastDisconnectAt = null;
let lastConnectedAt = null;
let lastTelegramDisconnectAlertAt = 0;
let cachedBaileysVersion = [2, 3000, 1027934701];
let isStartingWhatsApp = false;
let reconnectAttempts = 0;
let lastWatchdogProbeAt = 0;
let lastDecryptedInboundAt = Date.now();
let consecutiveCiphertextFailures = 0;
const lastSessionAssertByJid = new Map();
const serverStartedAt = Date.now();
let lastDeskSeenAt = 0;
const deskSseClients = new Set();
const pendingDeskResultWaiters = new Map();

function pushCommandToDeskSse(cmdObj) {
  if (deskSseClients.size === 0) return false;
  const payload = `event: command\ndata: ${JSON.stringify(cmdObj)}\n\n`;
  let delivered = false;
  for (const res of [...deskSseClients]) {
    try {
      res.write(payload);
      delivered = true;
    } catch (_) {
      deskSseClients.delete(res);
    }
  }
  return delivered;
}

async function dispatchDeskCommandAndWait({ command, confirmed = false, source = "mobile_app", waitMs = 8500 }) {
  const cmdText = String(command || "").trim();
  if (!cmdText) return { ok: false, error: "Comando vacío." };
  const deskSt = getDeskStatusInfo();
  if (!deskSt.online) {
    return {
      ok: false,
      error: `Su portátil (LILA Desk) aparece actualmente ${deskSt.label}.`,
    };
  }
  const isPowerCmd = /\b(?:apag[ao]|reinici[ao]|suspend[eo]|shutdown|restart|reboot|sleep)\b/i.test(cmdText);
  if (isPowerCmd && !confirmed) {
    return { ok: false, requiresConfirmation: true, error: "Se requiere confirmación explícita para acciones de energía." };
  }
  const nowMs = Date.now();
  const ttlMs = isPowerCmd ? 2 * 60 * 1000 : 15 * 60 * 1000;
  const cmdId = `desk_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const cmdObj = {
    id: cmdId,
    command: cmdText,
    confirmed: Boolean(confirmed),
    source,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: nowMs + ttlMs,
  };

  let waitPromise = null;
  if (waitMs > 0) {
    waitPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingDeskResultWaiters.delete(cmdId);
        resolve(null);
      }, waitMs);
      pendingDeskResultWaiters.set(cmdId, { resolve, timer });
    });
  }

  const deliveredNow = pushCommandToDeskSse(cmdObj);
  if (!deliveredNow) {
    pendingDeskCommands.push(cmdObj);
    if (pendingDeskCommands.length > 20) pendingDeskCommands.shift();
  }

  if (waitPromise && deliveredNow) {
    const livePayload = await waitPromise;
    if (livePayload !== null) {
      const liveText = typeof livePayload === "object" ? String(livePayload.text || "") : String(livePayload);
      const liveImg = typeof livePayload === "object" ? livePayload.imageBase64 || null : null;
      return {
        ok: true,
        delivered: true,
        realtime: true,
        result: liveText,
        message: liveText,
        ...(liveImg ? { imageBase64: liveImg } : {}),
      };
    }
  } else if (waitPromise) {
    const w = pendingDeskResultWaiters.get(cmdId);
    if (w) {
      clearTimeout(w.timer);
      pendingDeskResultWaiters.delete(cmdId);
    }
  }

  return {
    ok: true,
    delivered: deliveredNow,
    realtime: deliveredNow,
    message: deliveredNow
      ? `Orden enviada al portátil: "${cmdText}".`
      : `Orden encolada para el portátil: "${cmdText}".`,
  };
}

function pushDndStateToDeskSse(isActive) {
  if (deskSseClients.size === 0) return;
  const payload = `event: connected\ndata: ${JSON.stringify({ ok: true, dnd: Boolean(isActive) })}\n\n`;
  for (const res of [...deskSseClients]) {
    try {
      res.write(payload);
    } catch (_) {
      deskSseClients.delete(res);
    }
  }
}

function pushMemoryToDeskSse(key, value) {
  if (deskSseClients.size === 0 || !key || !value) return;
  const payload = `event: memory\ndata: ${JSON.stringify({ key: String(key), value: String(value), ts: Date.now() })}\n\n`;
  for (const res of [...deskSseClients]) {
    try {
      res.write(payload);
    } catch (_) {
      deskSseClients.delete(res);
    }
  }
}

function pushClipboardToDeskSse(payloadOrText, source = "cloud") {
  if (deskSseClients.size === 0) return false;
  let dataObj = null;
  if (typeof payloadOrText === "string") {
    const clean = payloadOrText.trim();
    if (!clean) return false;
    dataObj = { text: clean.slice(0, 8000), source, ts: Date.now() };
  } else if (payloadOrText && typeof payloadOrText === "object") {
    const cleanTxt = String(payloadOrText.text || "").trim();
    const imgB64 = String(payloadOrText.imageBase64 || "").trim();
    const mimeType = String(payloadOrText.mimeType || "image/jpeg").trim();
    if (!cleanTxt && !imgB64) return false;
    dataObj = {
      ...(cleanTxt ? { text: cleanTxt.slice(0, 8000) } : {}),
      ...(imgB64 ? { imageBase64: imgB64.slice(0, 5 * 1024 * 1024), mimeType } : {}),
      source: String(payloadOrText.source || source),
      ts: Date.now(),
    };
  }
  if (!dataObj) return false;
  const payload = `event: clipboard\ndata: ${JSON.stringify(dataObj)}\n\n`;
  let delivered = false;
  for (const res of [...deskSseClients]) {
    try {
      res.write(payload);
      delivered = true;
    } catch (_) {
      deskSseClients.delete(res);
    }
  }
  return delivered;
}

function pushNotificationToDeskSse(notifObj) {
  if (deskSseClients.size === 0 || !notifObj) return false;
  const payload = `event: notification\ndata: ${JSON.stringify({ ...notifObj, ts: Date.now() })}\n\n`;
  let delivered = false;
  for (const res of [...deskSseClients]) {
    try {
      res.write(payload);
      delivered = true;
    } catch (_) {
      deskSseClients.delete(res);
    }
  }
  return delivered;
}

function isQuietHoursNow() {
  const { timeStr } = getColombiaNowParts();
  // Horario nocturno anti-molestia: 22:30 a 07:00 hora Colombia
  return timeStr >= "22:30" || timeStr < "07:00";
}

function isTrivialClosingMessage(text) {
  const clean = String(text || "").trim();
  if (!clean || clean.length > 28) return false;
  if (/[¿?]/.test(clean)) return false;
  // Solo emojis o signos de puntuación
  const stripped = clean
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, "")
    .trim();
  if (!stripped) return true;
  return /^(?:ok|okay|oki|okis|listo|gracias|muchas gracias|dale|bien|super|genial|perfecto|entendido|vale|va|bueno|si|no|jaja+|jeje+|jiji+|chao|chau|bye|hasta luego|nos vemos|amen|bendiciones|tranqui|tranquilo|todo bien)$/.test(
    stripped
  );
}

function buildBusyModeExecutiveReport(bmSnapshot, expiredByTimer = false) {
  const reason = String(bmSnapshot?.reason || "").trim();
  const isGeneric =
    !reason || /^(en\s+modo\s+no\s+molestar|modo\s+no\s+molestar|no\s+molestar|ocupado(\s+en\s+este\s+momento)?)$/i.test(reason);
  const inbox = Array.isArray(bmSnapshot?.inbox) ? bmSnapshot.inbox : [];
  const prefix = expiredByTimer
    ? "El tiempo del Modo No Molestar ha concluido, Señor."
    : "Modo No Molestar desactivado, Señor.";

  if (inbox.length === 0) {
    return `${prefix} Todo tranquilo: no ingresaron mensajes pendientes mientras estuvo ocupado.`;
  }

  // Agrupar recados por remitente para un parte ejecutivo limpio
  const bySender = new Map();
  for (const item of inbox) {
    const sender = item.from || "Contacto";
    if (!bySender.has(sender)) bySender.set(sender, []);
    bySender.get(sender).push(String(item.text || "").trim());
  }
  const lines = [];
  for (const [sender, msgs] of bySender.entries()) {
    const joined = msgs.join(" / ").slice(0, 180);
    lines.push(`• *${sender}:* "${joined}"`);
  }
  const contextStr = isGeneric ? "Mientras estuvo ocupado" : `Mientras estuvo ${reason}`;
  return (
    `${prefix} ${contextStr} atendí ${bySender.size} chat(s):\n` +
    `${lines.join("\n")}\n\n` +
    `¿Desea que le responda a alguno?`
  );
}

function notifyOwnerBusyModeExpired(bmSnapshot) {
  const reportText = `🤖 *LILA:* ${buildBusyModeExecutiveReport(bmSnapshot, true)}`;
  const notifyJid = connectionStatus === "connected" && sock ? getOwnerNotificationJid() : null;
  if (notifyJid) {
    safeSendMessage(notifyJid, { text: reportText }).catch(() => {});
  }
  if (TELEGRAM_BOT_TOKEN && cloudState.telegramChatId) {
    sendTelegramMessage(cloudState.telegramChatId, reportText).catch(() => {});
  }
}

function ensureBusyModeFresh() {
  const bm = cloudState.busyMode;
  if (bm && bm.active && bm.untilTimestamp && Date.now() >= Number(bm.untilTimestamp)) {
    const snapshot = {
      reason: bm.reason,
      handledCount: bm.handledCount || 0,
      inbox: Array.isArray(bm.inbox) ? [...bm.inbox] : [],
    };
    bm.active = false;
    bm.untilTimestamp = null;
    bm.inbox = [];
    saveCloudState(true);
    pushDndStateToDeskSse(false);
    console.log("[LILA] ⏰ Modo No Molestar expirado automáticamente por temporizador.");
    notifyOwnerBusyModeExpired(snapshot);
    return true;
  }
  return false;
}

function getDeskStatusInfo() {
  if (deskSseClients.size > 0) {
    lastDeskSeenAt = Date.now();
    return { online: true, label: "EN LÍNEA / ENCENDIDO (canal tiempo real SSE)", secondsAgo: 0 };
  }
  if (!lastDeskSeenAt) {
    return { online: false, label: "DESCONECTADO / APAGADO (no se ha conectado desde el último inicio del servidor)", secondsAgo: null };
  }
  const secs = Math.max(0, Math.round((Date.now() - lastDeskSeenAt) / 1000));
  if (secs <= 120) {
    return { online: true, label: `EN LÍNEA / ENCENDIDO (último latido hace ${secs}s)`, secondsAgo: secs };
  }
  const mins = Math.round(secs / 60);
  return { online: false, label: `DESCONECTADO / APAGADO (última conexión hace ${mins} min)`, secondsAgo: secs };
}

// --- PERSISTENCIA EN DISCO (cloud_state.json + schedules.json) + MONGODB ---
const STATE_FILE = path.join(__dirname, "cloud_state.json");
const SCHEDULES_FILE = path.join(__dirname, "schedules.json");
const AUTH_FOLDER = path.join(__dirname, "auth_info_baileys");

// NOTA: SESSION_DATA solo se usa como semilla de emergencia si NO existe creds.json ni se pidió un reset limpio de QR
function maybeSeedFromEnvSessionData() {
  if (!process.env.SESSION_DATA || cloudState.sessionResetPendingQr) return;
  try {
    const credsPath = path.join(AUTH_FOLDER, "creds.json");
    if (fs.existsSync(credsPath)) return;
    if (!fs.existsSync(AUTH_FOLDER)) fs.mkdirSync(AUTH_FOLDER, { recursive: true });
    const rawCreds = Buffer.from(process.env.SESSION_DATA.trim(), "base64").toString("utf-8");
    fs.writeFileSync(credsPath, rawCreds, "utf-8");
    console.log("[LILA] ✅ Credenciales semilla restauradas desde SESSION_DATA.");
  } catch (err) {
    console.error("Error restaurando SESSION_DATA:", err.message);
  }
}

let cloudState = {
  learnedContacts: {
    paula: MOM_LID_JID,
    pechy: MOM_LID_JID,
    "mamá": MOM_LID_JID,
    mama: MOM_LID_JID,
    perla: "25568108142740@lid",
    "hermana perla": "25568108142740@lid",
    nelly: "105153885659196@lid",
    "hermana nelly": "105153885659196@lid",
  },
  agendaTasks: [],
  currentLocation: {
    placeName: null,
    lat: null,
    lon: null,
    wifiSsid: null,
    updatedAt: null,
  },
  gmailOAuth: {
    Personal: null,
    Uniguajira: null,
  },
  notifiedEmailIds: [],
  processedCommandIds: [],
  lastEmailContext: null,
  recentFetchedEmails: [],
  lilaNotificationGroupJid: null,
  guestModeEnabled: true,
  telegramChatId: null,
  relationships: {
    hermana: ["nelly", "perla"],
    mamá: ["paula"],
    mama: ["paula"],
  },
  busyMode: {
    active: false,
    reason: "ocupado en este momento",
    untilTimestamp: null,
    inbox: [],
  },
  overnightDigest: [],
  filteredSpamDigest: [],
};

const processedCommandIdsSet = new Set();

function hasProcessedCommand(msgId) {
  if (!msgId) return false;
  return processedCommandIdsSet.has(msgId) || (Array.isArray(cloudState.processedCommandIds) && cloudState.processedCommandIds.includes(msgId));
}

function markCommandProcessed(msgId) {
  if (!msgId) return;
  processedCommandIdsSet.add(msgId);
  if (!Array.isArray(cloudState.processedCommandIds)) cloudState.processedCommandIds = [];
  if (!cloudState.processedCommandIds.includes(msgId)) {
    cloudState.processedCommandIds.push(msgId);
    if (cloudState.processedCommandIds.length > 400) {
      cloudState.processedCommandIds.splice(0, cloudState.processedCommandIds.length - 400);
    }
    saveCloudState();
  }
}

// Escudo global anti-caídas (evita que desconexiones transitorias de red cierren Node con status 1 en Render)
process.on("unhandledRejection", (reason) => {
  console.error("[LILA Shield] Promesa rechazada capturada sin caída:", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
  console.error("[LILA Shield] Excepción capturada sin caída:", err?.message || err);
});

try {
  if (fs.existsSync(STATE_FILE)) {
    const loaded = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    cloudState = {
      ...cloudState,
      ...loaded,
      learnedContacts: { ...cloudState.learnedContacts, ...(loaded.learnedContacts || {}) },
      currentLocation: { ...cloudState.currentLocation, ...(loaded.currentLocation || {}) },
      gmailOAuth: { ...cloudState.gmailOAuth, ...(loaded.gmailOAuth || {}) },
      relationships: { ...cloudState.relationships, ...(loaded.relationships || {}) },
      busyMode: { ...cloudState.busyMode, ...(loaded.busyMode || {}) },
    };
    if (Array.isArray(cloudState.processedCommandIds)) {
      for (const id of cloudState.processedCommandIds) processedCommandIdsSet.add(id);
    }
  }
} catch (e) {
  console.error("Error cargando cloud_state.json:", e.message);
}

// Carga e inicialización profunda desde MongoDB Atlas
async function loadStateFromMongo() {
  if (!isMongoConnected || !mongoDb) return;
  try {
    const col = mongoDb.collection("cloud_state");
    const doc = await col.findOne({ _id: "main_state" });
    if (doc) {
      if (!OWNER_PHONE && doc.ownerPhone) OWNER_PHONE = String(doc.ownerPhone).replace(/\D/g, "");
      if (!MOM_LID_JID && doc.momLidJid) MOM_LID_JID = String(doc.momLidJid);
      if (!MOM_PHONE_DIGITS && doc.momPhoneDigits) MOM_PHONE_DIGITS = String(doc.momPhoneDigits);
      if (process.env.TELEGRAM_BOT_TOKEN) {
        TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN).trim();
      } else if (!TELEGRAM_BOT_TOKEN && doc.telegramBotToken) {
        TELEGRAM_BOT_TOKEN = String(doc.telegramBotToken).trim();
      }

      cloudState = {
        ...cloudState,
        ...doc,
        learnedContacts: {
          ...cloudState.learnedContacts,
          ...(doc.learnedContacts || {}),
          perla: "25568108142740@lid",
          "hermana perla": "25568108142740@lid",
          nelly: "105153885659196@lid",
          "hermana nelly": "105153885659196@lid",
          ...(MOM_LID_JID
            ? {
                paula: MOM_LID_JID,
                pechy: MOM_LID_JID,
                "mamá": MOM_LID_JID,
                mama: MOM_LID_JID,
              }
            : {}),
        },
        currentLocation: { ...cloudState.currentLocation, ...(doc.currentLocation || {}) },
        gmailOAuth: { ...cloudState.gmailOAuth, ...(doc.gmailOAuth || {}) },
        relationships: { ...cloudState.relationships, ...(doc.relationships || {}) },
        busyMode: { ...cloudState.busyMode, ...(doc.busyMode || {}) },
        agendaTasks: Array.isArray(doc.agendaTasks) ? doc.agendaTasks : cloudState.agendaTasks,
        notifiedEmailIds: Array.isArray(doc.notifiedEmailIds) ? doc.notifiedEmailIds : cloudState.notifiedEmailIds,
        processedCommandIds: Array.isArray(doc.processedCommandIds) ? doc.processedCommandIds : cloudState.processedCommandIds,
        lastEmailContext: doc.lastEmailContext || cloudState.lastEmailContext,
        recentFetchedEmails: Array.isArray(doc.recentFetchedEmails) ? doc.recentFetchedEmails : cloudState.recentFetchedEmails,
        lilaNotificationGroupJid: doc.lilaNotificationGroupJid || cloudState.lilaNotificationGroupJid,
        guestModeEnabled: typeof doc.guestModeEnabled === "boolean" ? doc.guestModeEnabled : cloudState.guestModeEnabled,
        telegramChatId: doc.telegramChatId || cloudState.telegramChatId,
        ownerPhone: doc.ownerPhone || OWNER_PHONE,
        momLidJid: doc.momLidJid || MOM_LID_JID,
        momPhoneDigits: doc.momPhoneDigits || MOM_PHONE_DIGITS,
        telegramBotToken: TELEGRAM_BOT_TOKEN || doc.telegramBotToken,
      };
      if (Array.isArray(cloudState.processedCommandIds)) {
        for (const id of cloudState.processedCommandIds) processedCommandIdsSet.add(id);
      }
      console.log(`[LILA] 🍃 Estado cargado desde MongoDB: ${cloudState.agendaTasks.length} tareas en agenda.`);
    }

    const schedCol = mongoDb.collection("schedules");
    const schedDocs = await schedCol.find({ active: true }).toArray();
    if (schedDocs && schedDocs.length > 0) {
      const existingIds = new Set(schedules.map((s) => s.id));
      let migratedRoutine = false;
      for (const s of schedDocs) {
        if (s.message === "Buenos días, Pechy. Espero que tengas un excelente día.") {
          s.message = "Saludo diario de buenos días natural, cálido y variado para mi mamá Pechy";
          s.useAI = true;
          if (!Array.isArray(s.recentGreetings) || s.recentGreetings.length === 0) {
            s.recentGreetings = ["Buenos días, Pechy. Espero que tengas un excelente día."];
          }
          migratedRoutine = true;
        }
        if (!existingIds.has(s.id)) schedules.push(s);
      }
      if (migratedRoutine) saveSchedules();
      console.log(`[LILA] 🍃 ${schedDocs.length} rutinas activas cargadas desde MongoDB.`);
    }

    const logsCol = mongoDb.collection("chat_logs");
    const recentLogs = await logsCol.find({}).sort({ timestamp: -1 }).limit(120).toArray();
    if (recentLogs && recentLogs.length > 0) {
      inboxMessages.push(...recentLogs.reverse());
    }
  } catch (err) {
    console.error("Error cargando estado desde MongoDB:", err.message);
  }
}

// Escritura diferencial con debounce (agrupa ráfagas y ahorra >90% de I/O y ancho de banda hacia MongoDB Atlas)
let saveStateTimer = null;
let lastSavedCloudStateJson = "";

async function flushCloudStateNow() {
  if (saveStateTimer) {
    clearTimeout(saveStateTimer);
    saveStateTimer = null;
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(cloudState);
  } catch (_) {
    return;
  }
  if (serialized === lastSavedCloudStateJson) return;
  lastSavedCloudStateJson = serialized;

  try {
    await fs.promises.writeFile(STATE_FILE, JSON.stringify(cloudState, null, 2), "utf-8");
  } catch (e) {
    console.error("Error guardando cloud_state.json:", e.message);
  }
  if (isMongoConnected && mongoDb) {
    try {
      const col = mongoDb.collection("cloud_state");
      const { _id, ...stateWithoutId } = cloudState;
      await col.updateOne(
        { _id: "main_state" },
        { $set: { ...stateWithoutId, updatedAt: new Date().toISOString() } },
        { upsert: true }
      );
    } catch (e) {
      console.error("Error guardando en MongoDB cloud_state:", e.message);
    }
  }
}

function saveCloudState(immediate = false) {
  if (immediate) {
    return flushCloudStateNow();
  }
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    flushCloudStateNow().catch(() => {});
  }, 2500);
  return Promise.resolve();
}

let schedules = [];
try {
  if (fs.existsSync(SCHEDULES_FILE)) {
    schedules = JSON.parse(fs.readFileSync(SCHEDULES_FILE, "utf-8"));
  }
} catch (_) {
  schedules = [];
}

let saveSchedulesTimer = null;
async function flushSchedulesNow() {
  if (saveSchedulesTimer) {
    clearTimeout(saveSchedulesTimer);
    saveSchedulesTimer = null;
  }
  try {
    await fs.promises.writeFile(SCHEDULES_FILE, JSON.stringify(schedules, null, 2), "utf-8");
  } catch (e) {
    console.error("Error guardando schedules:", e.message);
  }
  if (isMongoConnected && mongoDb) {
    try {
      const col = mongoDb.collection("schedules");
      const ops = schedules.map((item) => {
        const { _id, ...cleanItem } = item;
        return {
          updateOne: {
            filter: { id: cleanItem.id },
            update: { $set: cleanItem },
            upsert: true,
          },
        };
      });
      if (ops.length > 0) {
        await col.bulkWrite(ops, { ordered: false });
      }
    } catch (e) {
      console.error("Error guardando en MongoDB schedules:", e.message);
    }
  }
}

function saveSchedules(immediate = false) {
  if (immediate) {
    return flushSchedulesNow();
  }
  if (saveSchedulesTimer) clearTimeout(saveSchedulesTimer);
  saveSchedulesTimer = setTimeout(() => {
    flushSchedulesNow().catch(() => {});
  }, 1500);
  return Promise.resolve();
}

// --- PERSISTENCIA DIFERENCIAL ULTRA-LIVIANA DE WHATSAPP EN MONGODB (AHORRA 99.8% DE ANCHO DE BANDA) ---
let syncAuthTimeout = null;
let isSyncingAuth = false;
let pendingSyncAgain = false;
const lastSyncedAuthContent = new Map();

function scheduleSyncAuthToMongo(delayMs = 12000) {
  if (syncAuthTimeout) clearTimeout(syncAuthTimeout);
  syncAuthTimeout = setTimeout(() => {
    syncAllAuthToMongo().catch(() => {});
  }, delayMs);
}

async function clearAuthFromMongo() {
  lastSyncedAuthContent.clear();
  if (!isMongoConnected || !mongoDb) return;
  try {
    await mongoDb.collection("whatsapp_auth").deleteMany({});
    console.log("[LILA] 🍃 Sesión de WhatsApp limpiada en MongoDB.");
  } catch (err) {
    console.error("Error limpiando sesión en MongoDB:", err.message);
  }
}

async function restoreAuthFromMongo() {
  if (!isMongoConnected || !mongoDb) return;
  try {
    const col = mongoDb.collection("whatsapp_auth");
    const files = await col.find({}).toArray();
    if (files.length > 0) {
      if (!fs.existsSync(AUTH_FOLDER)) fs.mkdirSync(AUTH_FOLDER, { recursive: true });

      let restoredCount = 0;
      for (const f of files) {
        if (f.fileName && f.content) {
          const filePath = path.join(AUTH_FOLDER, f.fileName);
          fs.writeFileSync(filePath, f.content, "utf-8");
          lastSyncedAuthContent.set(f.fileName, f.content);
          restoredCount++;
        }
      }

      // Podar pre-keys consumidas muy antiguas si se acumulan (> 250 archivos) SIN tocar firstUnuploadedPreKeyId de creds.json
      const preKeyFiles = files
        .map((f) => f.fileName)
        .filter((name) => /^pre-key-\d+\.json$/.test(name || ""))
        .map((name) => ({ name, num: parseInt(name.replace(/\D/g, ""), 10) || 0 }))
        .sort((a, b) => a.num - b.num);

      if (preKeyFiles.length > 250) {
        const toPrune = preKeyFiles.slice(0, preKeyFiles.length - 150).map((x) => x.name);
        for (const oldPk of toPrune) {
          try {
            const p = path.join(AUTH_FOLDER, oldPk);
            if (fs.existsSync(p)) fs.unlinkSync(p);
            lastSyncedAuthContent.delete(oldPk);
          } catch (_) {}
        }
        await col.deleteMany({ fileName: { $in: toPrune } }).catch(() => {});
        console.log(`[LILA] 🧹 Podadas ${toPrune.length} pre-keys antiguas consumidas en MongoDB/disco.`);
      }

      console.log(`[LILA] 🍃 ${restoredCount} archivos activos de sesión de WhatsApp restaurados desde MongoDB.`);
    } else {
      maybeSeedFromEnvSessionData();
    }

    // Restaurar caché de mensajes enviados para responder a cualquier solicitud Signal Retry tras reinicios
    const sentCol = mongoDb.collection("sent_messages_cache");
    const cachedMsgs = await sentCol.find({}).sort({ updatedAt: -1 }).limit(60).toArray();
    for (const doc of cachedMsgs) {
      if (doc.msgId && doc.messageContent) {
        sentMessagesCache.set(doc.msgId, doc.messageContent);
        if (doc.remoteJid) {
          sentMessagesCache.set(`${doc.remoteJid}:${doc.msgId}`, doc.messageContent);
        }
      }
    }
  } catch (err) {
    console.error("Error restaurando sesión de WhatsApp desde MongoDB:", err.message);
  }
}

async function syncAllAuthToMongo() {
  if (!isMongoConnected || !mongoDb || !fs.existsSync(AUTH_FOLDER)) return;
  if (isSyncingAuth) {
    pendingSyncAgain = true;
    return;
  }
  isSyncingAuth = true;
  try {
    const files = fs.readdirSync(AUTH_FOLDER);
    if (!files.includes("creds.json")) return;
    const col = mongoDb.collection("whatsapp_auth");
    const currentFileSet = new Set();
    const bulkOps = [];
    const nowIso = new Date().toISOString();

    for (const file of files) {
      const fullPath = path.join(AUTH_FOLDER, file);
      try {
        if (fs.statSync(fullPath).isFile()) {
          currentFileSet.add(file);
          const content = fs.readFileSync(fullPath, "utf-8");
          // Solo subir a MongoDB si el archivo realmente cambió en bytes (evita gastar los 5 GB de ancho de banda de Render)
          if (lastSyncedAuthContent.get(file) !== content) {
            lastSyncedAuthContent.set(file, content);
            bulkOps.push({
              updateOne: {
                filter: { fileName: file },
                update: { $set: { fileName: file, content, updatedAt: nowIso } },
                upsert: true,
              },
            });
          }
        }
      } catch (_) {}
    }

    if (bulkOps.length > 0) {
      await col.bulkWrite(bulkOps, { ordered: false });
    }

    const removedFiles = [];
    for (const oldFile of lastSyncedAuthContent.keys()) {
      if (!currentFileSet.has(oldFile)) {
        removedFiles.push(oldFile);
        lastSyncedAuthContent.delete(oldFile);
      }
    }
    if (removedFiles.length > 0) {
      await col.deleteMany({ fileName: { $in: removedFiles } });
    }
  } catch (err) {
    console.error("Error respaldando sesión en MongoDB:", err.message);
  } finally {
    isSyncingAuth = false;
    if (pendingSyncAgain) {
      pendingSyncAgain = false;
      scheduleSyncAuthToMongo(5000);
    }
  }
}

// --- REGISTRO DE FINANZAS Y GASTOS (Nequi / Bancolombia / Efectivo) ---
function formatColombianPesos(num) {
  const n = Number(num) || 0;
  return "$" + n.toLocaleString("es-CO");
}

async function recordFinanceTransaction({
  from = "Señor Carlos",
  to = "General",
  amount = 0,
  numericAmount = 0,
  type = "gasto",
  category = "general",
  description = "",
  rawText = "",
  source = "whatsapp",
  emailId = null,
}) {
  const parsedNum = numericAmount > 0 ? Math.round(numericAmount) : parseColombianAmount(amount);
  const formattedAmount = parsedNum > 0 ? formatColombianPesos(parsedNum) : String(amount || "$0");
  const { dateStr, timeStr } = getColombiaNowParts();
  const normalizedType = /^(ingreso|income|recibido|abono|entrada)/i.test(String(type || "")) ? "ingreso" : "gasto";

  const entry = {
    from: String(from || "Señor Carlos").trim(),
    to: String(to || "General").trim(),
    amount: formattedAmount,
    numericAmount: parsedNum,
    type: normalizedType,
    category: String(category || "general").toLowerCase().trim(),
    description: String(description || "").trim(),
    rawText: String(rawText || "").trim(),
    source,
    emailId,
    dateStr,
    timeStr,
    timestamp: new Date().toISOString(),
  };

  if (!Array.isArray(cloudState.recentFinances)) cloudState.recentFinances = [];
  if (emailId && cloudState.recentFinances.some((f) => f.emailId === emailId)) {
    return null;
  }
  cloudState.recentFinances.push(entry);
  if (cloudState.recentFinances.length > 60) {
    cloudState.recentFinances.splice(0, cloudState.recentFinances.length - 60);
  }
  saveCloudState();

  if (isMongoConnected && mongoDb) {
    try {
      const col = mongoDb.collection("finances");
      if (emailId) {
        const exists = await col.findOne({ emailId });
        if (exists) return exists;
      }
      await col.insertOne(entry);
      console.log(`[LILA] 💰 Transacción registrada en MongoDB (${normalizedType}): ${formattedAmount} -> ${entry.to}`);
    } catch (e) {
      console.error("Error guardando finanzas en MongoDB:", e.message);
    }
  }
  return entry;
}

// --- CACHÉ SIGNAL Y REINTENTOS ROBUSTOS (Erradica "Esperando mensaje...") ---
function createSimpleCache(maxEntries = 3000) {
  const store = new Map();
  return {
    get: (key) => store.get(key),
    set: (key, val) => {
      store.set(key, val);
      if (store.size > maxEntries) {
        const oldest = store.keys().next().value;
        store.delete(oldest);
      }
    },
    del: (key) => store.delete(key),
    flushAll: () => store.clear(),
  };
}

const msgRetryCounterCache = createSimpleCache(3000);
const sentMessagesCache = new Map();
const lilaGeneratedMsgIds = new Set();

function markLilaOwnMessageId(id) {
  if (!id) return;
  lilaGeneratedMsgIds.add(id);
  if (lilaGeneratedMsgIds.size > 1000) {
    const oldest = lilaGeneratedMsgIds.values().next().value;
    lilaGeneratedMsgIds.delete(oldest);
  }
}

function rememberMessage(msgObj, persistToMongo = false) {
  if (!msgObj?.key?.id) return;
  const id = msgObj.key.id;
  const remoteJid = msgObj.key.remoteJid || "";
  const messageContent = msgObj.message;
  if (!messageContent) return;

  sentMessagesCache.set(id, messageContent);
  if (remoteJid) {
    sentMessagesCache.set(`${remoteJid}:${id}`, messageContent);
  }
  if (sentMessagesCache.size > 3000) {
    const firstKey = sentMessagesCache.keys().next().value;
    sentMessagesCache.delete(firstKey);
  }

  // Persistir en MongoDB únicamente los mensajes originados por LILA para reintentos Signal tras reinicios (con TTL automático de 24h)
  if (persistToMongo && isMongoConnected && mongoDb && msgObj?.key?.fromMe) {
    mongoDb
      .collection("sent_messages_cache")
      .updateOne(
        { msgId: id },
        { $set: { msgId: id, remoteJid, messageContent, updatedAt: new Date().toISOString(), createdAt: new Date() } },
        { upsert: true }
      )
      .catch(() => {});
  }
}

// Distingue con precisión entre grupos (@g.us), identidades vinculadas Signal (@lid) y teléfonos (@s.whatsapp.net)
function sanitizeAndFormatJid(rawInput) {
  if (!rawInput) return null;
  const raw = String(rawInput).trim();
  const momLidPrefix = MOM_LID_JID ? MOM_LID_JID.split("@")[0] : "";
  if (
    (MOM_PHONE_DIGITS && raw.includes(MOM_PHONE_DIGITS)) ||
    (momLidPrefix && raw.includes(momLidPrefix))
  ) {
    return MOM_LID_JID;
  }

  const digits = raw.replace(/@.*$/, "").replace(/:\d+$/, "").replace(/\D/g, "");
  if (!digits) return raw.includes("@") ? raw : null;

  // 1. Grupos de WhatsApp siempre inician con 120363 y tienen 17-19 dígitos
  if (raw.endsWith("@g.us") || (digits.startsWith("120363") && digits.length >= 16)) {
    return `${digits}@g.us`;
  }

  // 2. Si ya viene etiquetado explícitamente como @lid, respetarlo siempre
  if (raw.endsWith("@lid")) {
    return `${digits}@lid`;
  }

  // 3. Teléfono del creador (Señor Carlos)
  const ownerNum = OWNER_PHONE || connectedNumber;
  if (ownerNum && digits === ownerNum) {
    return `${ownerNum}@s.whatsapp.net`;
  }

  // 4. Número celular colombiano de 10 dígitos (3XXXXXXXXX) o 12 dígitos (573XXXXXXXXX)
  if (digits.length === 10 && digits.startsWith("3")) {
    return `57${digits}@s.whatsapp.net`;
  }
  if (digits.length === 12 && digits.startsWith("573")) {
    return `${digits}@s.whatsapp.net`;
  }

  // 5. Identificadores Signal Linked ID (@lid): tienen entre 13 y 15 dígitos (o 12 que no son 573...)
  // que anteriormente se corrompían al quitárseles el sufijo @lid durante el sync con LILA Desk
  if (digits.length >= 13 && digits.length <= 15 && !digits.startsWith("573") && !digits.startsWith("120363")) {
    return `${digits}@lid`;
  }

  if (raw.endsWith("@s.whatsapp.net")) {
    return `${digits}@s.whatsapp.net`;
  }
  if (/^\d{10,15}$/.test(digits)) {
    return `${digits}@s.whatsapp.net`;
  }
  return raw;
}

// Normaliza el JID respetando grupos (@g.us), identidades vinculadas (@lid) y el canal LID oficial de Mamá
function normalizeTargetJid(jid) {
  return sanitizeAndFormatJid(jid);
}

const sessionAssertedAt = new Map();

async function safeSendMessage(jid, content, options = {}) {
  if (!sock) throw new Error("Socket de WhatsApp no inicializado");
  const target = normalizeTargetJid(jid);
  const { ensureFreshSession, ...sendOpts } = options || {};
  const isExternalDirect = Boolean(
    target &&
      (target.endsWith("@s.whatsapp.net") || target.endsWith("@lid")) &&
      (!OWNER_PHONE || !target.includes(OWNER_PHONE))
  );

  // Refrescar sesión Signal solo cuando ensureFreshSession=true o si han pasado >30 min desde el último refresco en ese chat externo
  const lastAssert = sessionAssertedAt.get(target) || 0;
  const needsSessionRefresh =
    Boolean(ensureFreshSession) || (isExternalDirect && Date.now() - lastAssert > 30 * 60 * 1000);
  if (needsSessionRefresh && typeof sock.assertSessions === "function") {
    try {
      await Promise.race([
        sock.assertSessions([target], true),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      sessionAssertedAt.set(target, Date.now());
    } catch (_) {}
  }

  // Pre-generar y pre-guardar el mensaje en sentMessagesCache ANTES de enviarlo por red (elimina la condición de carrera de 8ms en reintentos Signal)
  const msgId = sendOpts.messageId || (typeof generateMessageIDV2 === "function" ? generateMessageIDV2(sock.user?.id) : undefined);
  if (msgId) {
    markLilaOwnMessageId(msgId);
    if (content?.text) {
      const preProto = {
        extendedTextMessage: { text: String(content.text) },
        conversation: String(content.text),
      };
      sentMessagesCache.set(msgId, preProto);
      if (target) {
        sentMessagesCache.set(`${target}:${msgId}`, preProto);
      }
    }
  }

  const finalOptions = msgId ? { ...sendOpts, messageId: msgId } : sendOpts;
  const sent = await sock.sendMessage(target, content, finalOptions);
  if (sent) {
    if (sent.key?.id) markLilaOwnMessageId(sent.key.id);
    rememberMessage(sent, true);
  }
  scheduleSyncAuthToMongo(ensureFreshSession || isExternalDirect ? 500 : 2000);
  return sent;
}

const inboxMessages = [];
const recentEmails = [];
const chatHistoryByJid = new Map();
const recentChatMessagesByJid = new Map();

function pushRecentChatMessage(jid, author, text) {
  if (!jid || !text) return;
  const clean = String(text).trim().slice(0, 320);
  if (!clean) return;
  let list = recentChatMessagesByJid.get(jid);
  if (!list) {
    list = [];
    recentChatMessagesByJid.set(jid, list);
  }
  list.push({ author: String(author || "Contacto"), text: clean, ts: Date.now() });
  if (list.length > 5) list.splice(0, list.length - 5);
  if (recentChatMessagesByJid.size > 120) {
    const oldestKey = recentChatMessagesByJid.keys().next().value;
    if (oldestKey) recentChatMessagesByJid.delete(oldestKey);
  }
}

// --- FECHA Y HORA EN COLOMBIA (America/Bogota) ---
function getColombiaNowParts() {
  const now = new Date();
  const colFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(colFormatter.formatToParts(now).map((p) => [p.type, p.value]));
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const timeStr = `${parts.hour}:${parts.minute}`;
  const readable = now.toLocaleDateString("es-CO", {
    timeZone: "America/Bogota",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return { dateStr, timeStr, readable, now };
}

function addDaysToDateStr(dateStr, daysDelta) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + daysDelta);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function calculateDaysDifference(targetDateStr, baseDateStr) {
  const [y1, m1, d1] = targetDateStr.split("-").map(Number);
  const [y2, m2, d2] = baseDateStr.split("-").map(Number);
  const dt1 = new Date(Date.UTC(y1, m1 - 1, d1));
  const dt2 = new Date(Date.UTC(y2, m2 - 1, d2));
  return Math.round((dt1 - dt2) / (1000 * 60 * 60 * 24));
}

// --- SINCRONIZACIÓN DE GRUPOS Y RESOLUCIÓN INTELIGENTE DE CONTACTOS/GRUPOS ---
function normalizeSearchKey(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^(el\s+grupo\s+de\s+whatsapp|grupo\s+de\s+whatsapp|el\s+grupo|grupo|chat|mi)\s+/i, "")
    .replace(/[^a-z0-9]/g, "");
}

function stripEmojisAndSymbols(str) {
  return String(str || "")
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const PROTECTED_CONTACT_KEYS = new Set(["paula", "pechy", "mamá", "mama", "lila", "carlos", "señor carlos", "hermana"]);

function canAssignContactJid(existingJid, nextJid, onlyIfMissing = false) {
  if (!nextJid) return false;
  if (!existingJid) return true;
  if (onlyIfMissing) return false;
  if (existingJid === nextJid) return false;
  // Nunca degradar un número clásico (@s.whatsapp.net) ni un grupo (@g.us) a una dirección interna oculta (@lid)
  if ((existingJid.endsWith("@s.whatsapp.net") || existingJid.endsWith("@g.us")) && nextJid.endsWith("@lid")) {
    return false;
  }
  return true;
}

function learnContactEntry(rawName, rawJid, persist = false, options = {}) {
  if (!rawName || !rawJid) return false;
  const formattedJid = sanitizeAndFormatJid(rawJid);
  if (!formattedJid || formattedJid === "status@broadcast") return false;

  const onlyIfMissing = Boolean(options?.onlyIfMissing);
  const cleanOriginal = String(rawName).toLowerCase().trim();
  const cleanAlphaCheck = stripEmojisAndSymbols(cleanOriginal);
  // Ignorar nombres de perfil que sean solo un punto ".", símbolos "i~" o emojis sin letras reales
  if (!cleanOriginal || cleanOriginal === "hermana" || /^\d+$/.test(cleanOriginal) || cleanAlphaCheck.length < 2) {
    return false;
  }

  let changed = false;
  if (!PROTECTED_CONTACT_KEYS.has(cleanOriginal) || !cloudState.learnedContacts[cleanOriginal]) {
    if (canAssignContactJid(cloudState.learnedContacts[cleanOriginal], formattedJid, onlyIfMissing)) {
      cloudState.learnedContacts[cleanOriginal] = formattedJid;
      changed = true;
    }
  }

  // También indexar el nombre limpio sin emojis ni signos (ej. "eimar💥" -> "eimar", "jair salcedo - 👽🤖" -> "jair salcedo")
  if (!formattedJid.endsWith("@g.us")) {
    const cleanAlpha = stripEmojisAndSymbols(cleanOriginal);
    if (cleanAlpha && cleanAlpha.length >= 3 && !PROTECTED_CONTACT_KEYS.has(cleanAlpha)) {
      if (canAssignContactJid(cloudState.learnedContacts[cleanAlpha], formattedJid, onlyIfMissing)) {
        cloudState.learnedContacts[cleanAlpha] = formattedJid;
        changed = true;
      }
      // Si tiene nombre y apellido ("jair salcedo"), registrar también el primer nombre ("jair") si no está ocupado por otro contacto
      const firstWord = cleanAlpha.split(" ")[0];
      if (
        firstWord &&
        firstWord.length >= 3 &&
        firstWord !== cleanAlpha &&
        !PROTECTED_CONTACT_KEYS.has(firstWord) &&
        !cloudState.learnedContacts[firstWord]
      ) {
        cloudState.learnedContacts[firstWord] = formattedJid;
        changed = true;
      }
    }
  }

  if (changed && persist) {
    saveCloudState();
  }
  return changed;
}

function ingestBaileysContactsList(contactsList) {
  if (!Array.isArray(contactsList) || contactsList.length === 0) return;
  let anyChanged = false;
  for (const c of contactsList) {
    if (!c) continue;
    const jid = c.id || c.jid;
    const lid = c.lid;
    // Priorizar el nombre agendado en el teléfono (c.name), luego verifiedName y luego notify (pushName)
    const names = [c.name, c.verifiedName, c.notify].filter((n) => n && typeof n === "string" && n.trim().length >= 2);
    for (const name of names) {
      if (jid && learnContactEntry(name, jid, false)) anyChanged = true;
      if (lid && !jid && learnContactEntry(name, lid, false)) anyChanged = true;
    }
  }
  if (anyChanged) {
    saveCloudState();
  }
}

async function syncWhatsAppGroups() {
  if (!sock || connectionStatus !== "connected") return;
  try {
    const groups = await sock.groupFetchAllParticipating();
    let changed = false;
    for (const [jid, meta] of Object.entries(groups || {})) {
      const subject = String(meta?.subject || "").trim();
      if (!subject || !jid.endsWith("@g.us")) continue;
      const lowerSub = subject.toLowerCase();
      if (cloudState.learnedContacts[lowerSub] !== jid) {
        cloudState.learnedContacts[lowerSub] = jid;
        changed = true;
      }
      if (normalizeSearchKey(subject) === "lila" || lowerSub === "lila") {
        if (cloudState.lilaNotificationGroupJid !== jid) {
          cloudState.lilaNotificationGroupJid = jid;
          changed = true;
          console.log(`[LILA] 🔔 Grupo oficial de notificaciones 'LILA' detectado: ${jid}`);
        }
      }
      // Si el metadata del grupo trae participantes con nombre/notify, aprenderlos también
      if (Array.isArray(meta?.participants)) {
        for (const p of meta.participants) {
          const pName = p?.name || p?.notify || p?.verifiedName;
          const pJid = p?.id || p?.jid;
          if (pName && pJid && learnContactEntry(pName, pJid, false)) {
            changed = true;
          }
        }
      }
    }
    if (changed) saveCloudState();
  } catch (err) {
    console.error("Error sincronizando grupos de WhatsApp:", err.message);
  }
}

function getOwnerNotificationJid() {
  if (cloudState.lilaNotificationGroupJid && cloudState.lilaNotificationGroupJid.endsWith("@g.us")) {
    return cloudState.lilaNotificationGroupJid;
  }
  if (cloudState.learnedContacts["lila"] && cloudState.learnedContacts["lila"].endsWith("@g.us")) {
    return cloudState.learnedContacts["lila"];
  }
  const ownerNum = OWNER_PHONE || connectedNumber;
  return ownerNum ? `${ownerNum}@s.whatsapp.net` : null;
}

function isSelfOrOwnerTarget(str) {
  const s = String(str || "").toLowerCase().trim();
  const norm = normalizeSearchKey(s);
  return (
    [
      "lila_group",
      "notificaciones_lila",
      "carlos",
      "señor carlos",
      "senor carlos",
      "sr carlos",
      "carlos uriana",
      "yo",
      "mi",
      "mí",
      "a mi",
      "a mí",
      "me",
      "owner",
      "creador",
      "lila",
      "grupo lila",
    ].includes(s) ||
    ["carlos", "senorcarlos", "srcarlos", "carlosuriana", "yo", "ami", "owner", "creador", "lilagroup", "grupolila"].includes(norm) ||
    Boolean(OWNER_PHONE && s.includes(OWNER_PHONE))
  );
}

function isFamilyVipJid(jid, pushName = "") {
  const j = String(jid || "").toLowerCase();
  const p = String(pushName || "").toLowerCase();
  if (!j) return false;
  if (MOM_LID_JID && j.includes(MOM_LID_JID.split("@")[0])) return true;
  if (MOM_PHONE_DIGITS && j.includes(MOM_PHONE_DIGITS)) return true;
  if (j.includes("25568108142740") || j.includes("105153885659196")) return true;
  const perlaJid = cloudState.learnedContacts?.["perla"] || "";
  const nellyJid = cloudState.learnedContacts?.["nelly"] || "";
  if (perlaJid && j.includes(perlaJid.split("@")[0])) return true;
  if (nellyJid && j.includes(nellyJid.split("@")[0])) return true;
  if (["paula", "pechy", "mamá", "mama", "perla", "nelly", "hermana"].some((k) => p.includes(k))) return true;
  return false;
}

function capitalizeWords(str) {
  return String(str || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

// Resuelve el nombre limpio de quien escribe (evita "Hola, .." cuando el contacto tiene "." o un emoji en su perfil)
function resolveSenderDisplayName(remoteJid, pushName = "") {
  const j = String(remoteJid || "").toLowerCase();
  if ((MOM_LID_JID && j.includes(MOM_LID_JID.split("@")[0])) || (MOM_PHONE_DIGITS && j.includes(MOM_PHONE_DIGITS))) {
    return { greetingName: "Pechy", reportName: "Mamá (Pechy)" };
  }
  if (j.includes("105153885659196") || (cloudState.learnedContacts?.["nelly"] && j.includes(cloudState.learnedContacts["nelly"].split("@")[0]))) {
    return { greetingName: "Nelly", reportName: "Nelly" };
  }
  if (j.includes("25568108142740") || (cloudState.learnedContacts?.["perla"] && j.includes(cloudState.learnedContacts["perla"].split("@")[0]))) {
    return { greetingName: "Perla", reportName: "Perla" };
  }

  // Buscar en learnedContacts si hay un nombre alfabético limpio para este JID
  const jidPrefix = j.split("@")[0];
  if (jidPrefix) {
    for (const [k, val] of Object.entries(cloudState.learnedContacts || {})) {
      if (String(val || "").includes(jidPrefix)) {
        const cleanK = stripEmojisAndSymbols(k);
        if (cleanK && cleanK.length >= 2 && !/^\d+$/.test(cleanK)) {
          const firstWord = capitalizeWords(cleanK.split(" ")[0]);
          const fullCap = capitalizeWords(cleanK);
          return { greetingName: firstWord, reportName: fullCap };
        }
      }
    }
  }

  const cleanPush = stripEmojisAndSymbols(pushName);
  if (cleanPush && cleanPush.length >= 2 && !/^\d+$/.test(cleanPush)) {
    const firstWord = capitalizeWords(cleanPush.split(" ")[0]);
    const fullCap = capitalizeWords(cleanPush);
    return { greetingName: firstWord, reportName: fullCap };
  }

  return { greetingName: "", reportName: pushName && pushName !== "." ? pushName : `Contacto (${jidPrefix})` };
}

function resolveContactTarget(target, _depth = 0) {
  if (!target) return { ok: false, error: "No se indicó destinatario." };
  const raw = String(target).trim();
  const lower = raw
    .toLowerCase()
    .replace(/^(el\s+grupo\s+de\s+whatsapp|grupo\s+de\s+whatsapp|el\s+grupo|grupo|mi|a\s+mi)\s+/i, "")
    .trim();
  const normTarget = normalizeSearchKey(lower);

  if (isSelfOrOwnerTarget(raw) || isSelfOrOwnerTarget(lower)) {
    const notifJid = getOwnerNotificationJid();
    return { ok: true, jid: notifJid, canonicalName: "Señor Carlos (Grupo LILA)", relationship: "owner_group" };
  }

  if (lower === "hermana" || lower === "hermanas" || raw.toLowerCase() === "mi hermana") {
    return {
      ok: false,
      ambiguous: true,
      error: "Señor Carlos, usted tiene dos hermanas: Nelly y Perla. ¿A cuál de las dos desea escribirle?",
    };
  }

  // Resolución dinámica de relaciones aprendidas (ej. "prima" -> "Vero", "tía" -> "Carmen", etc.)
  const relMap = cloudState.relationships || {};
  const relEntry = relMap[lower] || relMap[normTarget];
  if (relEntry && _depth < 2) {
    const list = Array.isArray(relEntry) ? relEntry : [relEntry];
    if (list.length === 1) {
      return resolveContactTarget(list[0], _depth + 1);
    }
    if (list.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        error: `Señor Carlos, usted tiene registradas varias personas como '${lower}': ${list.join(" y ")}. ¿A cuál de ellas se refiere?`,
      };
    }
  }

  if (["prima", "primo", "tía", "tia", "tío", "tio", "abuela", "abuelo", "novia", "papá", "papa", "hermano"].includes(lower) && !cloudState.learnedContacts[lower]) {
    return {
      ok: false,
      ambiguous: true,
      error: `Señor Carlos, aún no tengo asociado quién es su '${lower}'. ¿Me indica cómo se llama (ej. "mi ${lower} es Vero") para aprenderlo de forma permanente?`,
    };
  }

  const momLidPrefix = MOM_LID_JID ? MOM_LID_JID.split("@")[0] : "";
  if (
    ["mamá", "mama", "mami", "madre", "paula", "pechy"].includes(lower) ||
    ["mama", "mami", "madre", "paula", "pechy"].includes(normTarget) ||
    Boolean(MOM_PHONE_DIGITS && raw.includes(MOM_PHONE_DIGITS)) ||
    Boolean(momLidPrefix && raw.includes(momLidPrefix))
  ) {
    const momTarget =
      MOM_LID_JID ||
      cloudState.learnedContacts["paula"] ||
      cloudState.learnedContacts["pechy"] ||
      cloudState.learnedContacts["mamá"];
    return { ok: true, jid: momTarget, canonicalName: "Paula (Pechy)", relationship: "mother" };
  }

  if (raw.includes("@s.whatsapp.net") || raw.includes("@g.us") || raw.includes("@lid")) {
    const cleanJ = sanitizeAndFormatJid(raw);
    return { ok: true, jid: cleanJ, canonicalName: raw.split("@")[0], relationship: "general" };
  }

  if (cloudState.learnedContacts[lower]) {
    const cleanJ = sanitizeAndFormatJid(cloudState.learnedContacts[lower]);
    return {
      ok: true,
      jid: cleanJ,
      canonicalName: raw,
      relationship: ["nelly", "perla"].includes(lower) ? "sister" : "general",
    };
  }

  // Búsqueda exacta sin espacios, tildes ni emojis (ej. "eimar" === "eimar💥", "cuarto game r" === "Cuarto gamer")
  for (const [name, rawJid] of Object.entries(cloudState.learnedContacts)) {
    if (normTarget && normalizeSearchKey(name) === normTarget) {
      const jid = sanitizeAndFormatJid(rawJid);
      return { ok: true, jid, canonicalName: name, relationship: "general" };
    }
  }

  // Búsqueda por primer nombre o palabra completa sin emojis (ej. "Jair" -> "jair salcedo - 👽🤖", "Gleider" -> "gleider ramírez")
  const wordMatches = [];
  for (const [name, rawJid] of Object.entries(cloudState.learnedContacts)) {
    const cleanWords = stripEmojisAndSymbols(name)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .split(" ")
      .filter(Boolean);
    if (normTarget.length >= 3 && cleanWords.includes(normTarget)) {
      wordMatches.push({ name, jid: sanitizeAndFormatJid(rawJid) });
    }
  }
  const uniqueWordJids = [...new Set(wordMatches.map((m) => m.jid))];
  if (uniqueWordJids.length === 1) {
    return { ok: true, jid: uniqueWordJids[0], canonicalName: wordMatches[0].name, relationship: "general" };
  }
  if (uniqueWordJids.length > 1) {
    const byWordJid = new Map();
    for (const m of wordMatches) {
      if (!byWordJid.has(m.jid)) byWordJid.set(m.jid, m.name);
    }
    const wordList = [...byWordJid.entries()]
      .map(([j, n]) => `${n} (${j.endsWith("@g.us") ? "Grupo" : j.endsWith("@lid") ? "Chat privado" : "+" + j.split("@")[0]})`)
      .join(", ");
    return {
      ok: false,
      ambiguous: true,
      error: `Señor Carlos, encontré varios contactos con el nombre '${raw}': ${wordList}. ¿A cuál de ellos desea que le escriba?`,
    };
  }

  const matches = [];
  for (const [name, rawJid] of Object.entries(cloudState.learnedContacts)) {
    const normName = normalizeSearchKey(name);
    if (!normName || normName.length < 2) continue;
    if (
      name.includes(lower) ||
      (name.length >= 3 && lower.includes(name)) ||
      (normTarget.length >= 3 && (normName.includes(normTarget) || normTarget.includes(normName)))
    ) {
      matches.push({ name, jid: sanitizeAndFormatJid(rawJid) });
    }
  }
  const uniqueJids = [...new Set(matches.map((m) => m.jid))];
  if (uniqueJids.length === 1) {
    return { ok: true, jid: uniqueJids[0], canonicalName: matches[0].name, relationship: "general" };
  }
  if (uniqueJids.length > 1) {
    // Agrupar por JID único para no mostrar duplicados de alias (ej. "eimar" y "eimar💥" con el mismo JID)
    const byJid = new Map();
    for (const m of matches) {
      if (!byJid.has(m.jid)) byJid.set(m.jid, m.name);
    }
    const namesList = [...byJid.entries()]
      .map(([j, n]) => `${n} (${j.endsWith("@g.us") ? "Grupo" : j.endsWith("@lid") ? "Chat privado" : "+" + j.split("@")[0]})`)
      .join(", ");
    return {
      ok: false,
      ambiguous: true,
      error: `Señor Carlos, encontré varios chats o contactos que coinciden con '${raw}': ${namesList}. ¿A cuál de ellos se refiere?`,
    };
  }

  let digits = raw.replace(/\D/g, "");
  if (digits.length >= 10) {
    const formatted = sanitizeAndFormatJid(digits);
    return { ok: true, jid: formatted, canonicalName: `+${digits}`, relationship: "general" };
  }

  return {
    ok: false,
    error: `Señor Carlos, revisé toda su agenda sincronizada de WhatsApp y aún no aparece ningún contacto ni grupo llamado '${raw}'. ¿Me indica su número o cómo lo tiene guardado para registrarlo?`,
  };
}

async function resolveContactTargetAsync(target) {
  let res = resolveContactTarget(target);
  if (!res.ok && !res.ambiguous) {
    await syncWhatsAppGroups();
    res = resolveContactTarget(target);
  }
  return res;
}

function toWhatsAppJid(target) {
  const res = resolveContactTarget(target);
  return res.ok ? res.jid : null;
}

// --- CLIMA EN VIVO (Riohacha, Hatonuevo y Geocodificación Global) ---
const WEATHER_CODES = {
  0: "cielo despejado",
  1: "mayormente despejado",
  2: "parcialmente nublado",
  3: "nublado",
  45: "neblina",
  51: "llovizna ligera",
  53: "llovizna moderada",
  61: "lluvia ligera",
  63: "lluvia moderada",
  65: "lluvia fuerte",
  80: "chubascos ligeros",
  81: "chubascos moderados",
  82: "chubascos fuertes",
  95: "tormenta eléctrica",
};

async function fetchSingleCityWeather(name, lat, lon) {
  const headers = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LILA/1.0" };
  const WEATHER_TIMEOUT_MS = 6000;

  // 1. Fuente principal (estaciones meteorológicas reales): OpenWeatherMap
  if (OPENWEATHER_API_KEY) {
    try {
      const owmUrl = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&units=metric&lang=es&appid=${encodeURIComponent(
        OPENWEATHER_API_KEY
      )}`;
      const owmRes = await fetchWithTimeout(owmUrl, { headers }, WEATHER_TIMEOUT_MS);
      if (owmRes.ok) {
        const d = await owmRes.json();
        const temp = typeof d?.main?.temp === "number" ? d.main.temp.toFixed(1) : d?.main?.temp;
        const feels = typeof d?.main?.feels_like === "number" ? d.main.feels_like.toFixed(1) : temp;
        const hum = d?.main?.humidity ?? "N/D";
        const desc = d?.weather?.[0]?.description || "condiciones variables";
        const maxT = typeof d?.main?.temp_max === "number" ? d.main.temp_max.toFixed(1) : temp;
        const minT = typeof d?.main?.temp_min === "number" ? d.main.temp_min.toFixed(1) : temp;
        return `${name}: ${temp} °C (sensación térmica de ${feels} °C), ${desc}, humedad del ${hum} % (máx. ${maxT} °C / mín. ${minT} °C).`;
      }
    } catch (_) {}
  }

  // 2. Respaldo automático: Open-Meteo (con filtro anti-falsa llovizna cuando precipitation < 0.2 mm)
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`;
    const res = await fetchWithTimeout(url, { headers }, WEATHER_TIMEOUT_MS);
    if (res.ok) {
      const data = await res.json();
      const cur = data.current || {};
      const daily = data.daily || {};
      const precipMm = Number(cur.precipitation || 0);
      const code = Number(cur.weather_code);
      let desc = WEATHER_CODES[code] || "condiciones variables";
      if ((code === 51 || code === 53 || code === 55) && precipMm < 0.2) {
        desc = "parcialmente nublado";
      }
      const maxT = daily.temperature_2m_max?.[0] ?? cur.temperature_2m;
      const minT = daily.temperature_2m_min?.[0] ?? cur.temperature_2m;
      const rainProb = daily.precipitation_probability_max?.[0] ?? 0;
      const rainNote = rainProb > 0 ? `, probabilidad máxima de lluvia en el día del ${rainProb} %` : "";
      return `${name}: ${cur.temperature_2m} °C (sensación térmica de ${cur.apparent_temperature} °C), ${desc}, humedad del ${cur.relative_humidity_2m} %${rainNote} (máx. ${maxT} °C / mín. ${minT} °C).`;
    }
  } catch (_) {}

  // 3. Respaldo secundario wttr.in
  const wttrUrl = `https://wttr.in/${encodeURIComponent(name)}?format=j1`;
  const wRes = await fetchWithTimeout(wttrUrl, { headers }, WEATHER_TIMEOUT_MS);
  if (!wRes.ok) throw new Error(`HTTP ${wRes.status}`);
  const wData = await wRes.json();
  const c = wData?.current_condition?.[0] || {};
  const tempC = c.temp_C || "30";
  const feelsC = c.FeelsLikeC || tempC;
  const hum = c.humidity || "75";
  const desc = c.lang_es?.[0]?.value || c.weatherDesc?.[0]?.value || "cielo variable";
  return `${name}: ${tempC} °C (sensación térmica de ${feelsC} °C), ${desc.toLowerCase()}, humedad del ${hum} %.`;
}

async function getWeatherLive(cityQuery = "") {
  try {
    const cleanCity = String(cityQuery || "").trim();
    const lowerCity = cleanCity.toLowerCase();

    if (!cleanCity || ["actual", "hoy", "aqui", "aquí", "mi ubicacion", "mi ubicación", "clima"].includes(lowerCity)) {
      const riohacha = await fetchSingleCityWeather("Riohacha", 11.5444, -72.9072);
      const hatonuevo = await fetchSingleCityWeather("Hatonuevo", 11.0672, -72.7647);
      return `- ${riohacha}\n- ${hatonuevo}`;
    }

    if (lowerCity.includes("riohacha") || lowerCity.includes("uniguajira") || lowerCity.includes("universidad")) {
      return await fetchSingleCityWeather("Riohacha (La Guajira)", 11.5444, -72.9072);
    }
    if (lowerCity.includes("hatonuevo") || lowerCity.includes("pueblo")) {
      return await fetchSingleCityWeather("Hatonuevo (La Guajira)", 11.0672, -72.7647);
    }

    const headers = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LILA/1.0" };
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleanCity)}&count=1&language=es&format=json`;
    const geoRes = await fetch(geoUrl, { headers });
    if (geoRes.ok) {
      const geoData = await geoRes.json();
      const hit = geoData?.results?.[0];
      if (hit) {
        const label = `${hit.name}${hit.admin1 ? ", " + hit.admin1 : ""} (${hit.country || ""})`;
        return await fetchSingleCityWeather(label, hit.latitude, hit.longitude);
      }
    }
    return await fetchSingleCityWeather(cleanCity, 11.5444, -72.9072);
  } catch (e) {
    return `En Riohacha y Hatonuevo la temperatura actual ronda los 30 °C (detalle técnico: ${e.message}).`;
  }
}

// --- CONEXIÓN GMAIL INTEGRAL (Lectura, Búsqueda, Envío, Respuesta y Reenvío) ---
async function getAccessTokenFromOAuth(oauthCreds) {
  if (!oauthCreds || !oauthCreds.refresh_token || !oauthCreds.client_id || !oauthCreds.client_secret) {
    return null;
  }
  const params = new URLSearchParams({
    client_id: oauthCreds.client_id,
    client_secret: oauthCreds.client_secret,
    refresh_token: oauthCreds.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await fetch(oauthCreds.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OAuth HTTP ${res.status}: ${errText.slice(0, 120)}`);
  }
  const data = await res.json();
  return data.access_token;
}

function resolveGmailAccountCreds(accountName = "Personal") {
  const isUni = accountName.toLowerCase().includes("uni");
  if (isUni) {
    return (
      cloudState.gmailOAuth?.Uniguajira ||
      (process.env.GMAIL_REFRESH_TOKEN_UNI
        ? {
            client_id: process.env.GMAIL_CLIENT_ID,
            client_secret: process.env.GMAIL_CLIENT_SECRET,
            refresh_token: process.env.GMAIL_REFRESH_TOKEN_UNI,
          }
        : null)
    );
  }
  return (
    cloudState.gmailOAuth?.Personal ||
    (process.env.GMAIL_REFRESH_TOKEN_PERSONAL
      ? {
          client_id: process.env.GMAIL_CLIENT_ID,
          client_secret: process.env.GMAIL_CLIENT_SECRET,
          refresh_token: process.env.GMAIL_REFRESH_TOKEN_PERSONAL,
        }
      : null)
  );
}

// Envío y Respuesta nativa vía Gmail API (RFC 2822 base64url)
async function sendOrReplyGmail({ to, subject, body, account = "Personal", inReplyTo = null, threadId = null }) {
  const creds = resolveGmailAccountCreds(account);
  if (!creds) {
    throw new Error(`No hay credenciales registradas para la cuenta '${account}'.`);
  }
  const accessToken = await getAccessTokenFromOAuth(creds);
  if (!accessToken) throw new Error("No se pudo obtener el token de acceso de Gmail.");

  const headers = [
    `To: ${to}`,
    `Subject: ${subject}`,
    "Content-Type: text/plain; charset=UTF-8",
    "MIME-Version: 1.0",
  ];
  if (inReplyTo) {
    headers.push(`In-Reply-To: ${inReplyTo}`);
    headers.push(`References: ${inReplyTo}`);
  }

  const emailRaw = headers.join("\r\n") + "\r\n\r\n" + body;
  const encodedEmail = Buffer.from(emailRaw, "utf-8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const payload = { raw: encodedEmail };
  if (threadId) payload.threadId = threadId;

  const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gmail API HTTP ${res.status}: ${errText.slice(0, 150)}`);
  }
  const data = await res.json();
  return { ok: true, id: data.id, threadId: data.threadId, account, to };
}

// extractCleanEmailBody importado desde ./src/services/email_parser.js

async function queryGmailAccountLive(accountName, oauthCreds, query = "is:unread newer_than:2d", maxResults = 5) {
  const accessToken = await getAccessTokenFromOAuth(oauthCreds);
  if (!accessToken) return null;

  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${maxResults}`;
  const listRes = await fetchWithTimeout(listUrl, { headers: { Authorization: `Bearer ${accessToken}` } }, 12000);
  if (!listRes.ok) throw new Error(`Gmail API (${accountName}) HTTP ${listRes.status}`);
  const listData = await listRes.json();
  const messages = listData.messages || [];
  if (messages.length === 0) return { account: accountName, emails: [] };

  const detailed = [];
  for (const m of messages.slice(0, maxResults)) {
    const msgUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=full`;
    const msgRes = await fetchWithTimeout(msgUrl, { headers: { Authorization: `Bearer ${accessToken}` } }, 12000);
    if (msgRes.ok) {
      const msgData = await msgRes.json();
      const headers = msgData.payload?.headers || [];
      const from = headers.find((h) => h.name.toLowerCase() === "from")?.value || "Desconocido";
      const emailMatch = from.match(/<([^>]+@[^>]+)>/) || from.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
      const emailAddress = emailMatch ? emailMatch[1].trim() : from.trim();
      const subject = headers.find((h) => h.name.toLowerCase() === "subject")?.value || "Sin asunto";
      const messageIdHeader = headers.find((h) => h.name.toLowerCase() === "message-id")?.value || null;
      const bodyClean = extractCleanEmailBody(msgData.payload, 1000);
      detailed.push({
        id: m.id,
        threadId: msgData.threadId,
        messageIdHeader,
        account: accountName,
        from,
        emailAddress,
        subject,
        snippet: bodyClean || msgData.snippet || "",
      });
    }
  }
  return { account: accountName, emails: detailed };
}

async function checkGmailLive(query = "is:unread newer_than:2d", targetAccount = "All") {
  const accounts = [];
  const pCreds = resolveGmailAccountCreds("Personal");
  const uCreds = resolveGmailAccountCreds("Uniguajira");

  if ((targetAccount === "All" || targetAccount.toLowerCase().includes("personal")) && pCreds) {
    accounts.push(["Personal", pCreds]);
  }
  if ((targetAccount === "All" || targetAccount.toLowerCase().includes("uni")) && uCreds) {
    accounts.push(["Uniguajira", uCreds]);
  }

  const lines = [];
  const newlyFetched = [];
  for (const [accName, creds] of accounts) {
    try {
      const res = await queryGmailAccountLive(accName, creds, query, 5);
      if (res) {
        if (res.emails.length === 0) {
          lines.push(`Bandeja ${accName}: No hay correos nuevos que coincidan con '${query}'.`);
        } else {
          lines.push(`Bandeja ${accName} (${res.emails.length} encontrados):`);
          for (const e of res.emails) {
            newlyFetched.push(e);
            lines.push(`- De: ${e.from} [Correo para responder: ${e.emailAddress}] | Asunto: ${e.subject} | Resumen: ${e.snippet}`);
          }
        }
      }
    } catch (err) {
      lines.push(`Bandeja ${accName}: Error al consultar (${err.message}).`);
    }
  }

  if (newlyFetched.length > 0) {
    // El correo #1 (más reciente) queda como contexto principal de respuesta inmediata
    cloudState.lastEmailContext = newlyFetched[0];
    if (!Array.isArray(cloudState.recentFetchedEmails)) cloudState.recentFetchedEmails = [];
    for (const e of newlyFetched.reverse()) {
      cloudState.recentFetchedEmails = [
        e,
        ...cloudState.recentFetchedEmails.filter((x) => x.id !== e.id),
      ].slice(0, 20);
    }
    saveCloudState();
  }

  if (lines.length > 0) return lines.join("\n");

  if (recentEmails.length > 0) {
    return (
      "Últimos correos registrados:\n" +
      recentEmails
        .slice(-5)
        .map((e, i) => `${i + 1}. [${e.account}] De: ${e.from} | Asunto: ${e.subject} | Resumen: ${e.snippet}`)
        .join("\n")
    );
  }

  return "No tiene ningún correo nuevo no leído en sus bandejas en este momento.";
}

// --- AGENDA UNIFICADA Y RECORDATORIOS ESCALONADOS ---
function scheduleEscalatedRemindersForTask(task) {
  const { dateStr: todayStr, timeStr: currentHHMM } = getColombiaNowParts();
  const eventId = task.id;
  const ownerTarget = "lila_group";
  const createdReminders = [];

  // 1. Recordatorio 3 días antes (08:00 a.m.) - Solo si no ha pasado la hora hoy
  const date3DaysBefore = addDaysToDateStr(task.dueDate, -3);
  const is3dValid =
    date3DaysBefore > todayStr ||
    (date3DaysBefore === todayStr && "08:00" > currentHHMM);

  if (is3dValid) {
    schedules.push({
      id: `${eventId}_3d`,
      parentEventId: eventId,
      target: ownerTarget,
      specificDate: date3DaysBefore,
      time: "08:00",
      message: `📅 *Recordatorio anticipado (faltan 3 días):* Señor Carlos, le recuerdo que el ${task.dueDate} tiene programado: *${task.title}*${task.notes ? " (" + task.notes + ")" : ""}.`,
      recurring: false,
      useAI: false,
      active: true,
      lastSentDate: null,
    });
    createdReminders.push(`3 días antes (${date3DaysBefore} a las 08:00)`);
  }

  // 2. Recordatorio 1 día antes (18:00 / 6:00 p.m.)
  const date1DayBefore = addDaysToDateStr(task.dueDate, -1);
  const is1dValid =
    date1DayBefore > todayStr ||
    (date1DayBefore === todayStr && "18:00" > currentHHMM);

  if (is1dValid) {
    schedules.push({
      id: `${eventId}_1d`,
      parentEventId: eventId,
      target: ownerTarget,
      specificDate: date1DayBefore,
      time: "18:00",
      message: `⚠️ *Recordatorio para mañana:* Señor Carlos, mañana (${task.dueDate}) tiene pendiente: *${task.title}*${task.notes ? " (" + task.notes + ")" : ""}.`,
      recurring: false,
      useAI: false,
      active: true,
      lastSentDate: null,
    });
    createdReminders.push(`1 día antes (${date1DayBefore} a las 18:00)`);
  }

  // 3. Recordatorio el mismo día
  const morningTime = task.dueTime && task.dueTime !== "08:00" ? task.dueTime : "07:00";
  const isSameDayValid =
    task.dueDate > todayStr ||
    (task.dueDate === todayStr && morningTime > currentHHMM);

  if (isSameDayValid) {
    schedules.push({
      id: `${eventId}_0d`,
      parentEventId: eventId,
      target: ownerTarget,
      specificDate: task.dueDate,
      time: morningTime,
      message: `🔔 *Recordatorio de hoy:* Buenos días, Señor Carlos. Hoy (${task.dueDate}) tiene programado: *${task.title}*${task.notes ? " (" + task.notes + ")" : ""}.`,
      recurring: false,
      useAI: false,
      active: true,
      lastSentDate: null,
    });
    createdReminders.push(`el mismo día (${task.dueDate} a las ${morningTime})`);
  }

  return createdReminders;
}

function createAgendaEventWithReminders({ title, dueDate, dueTime = "07:00", notes = "" }) {
  const eventId = "ev_" + Date.now().toString(36);
  const task = {
    id: eventId,
    title: String(title).trim(),
    dueDate: String(dueDate).trim(),
    dueTime: String(dueTime || "07:00").trim(),
    notes: String(notes || "").trim(),
    createdAt: new Date().toISOString(),
    completed: false,
  };
  cloudState.agendaTasks.push(task);

  const createdReminders = scheduleEscalatedRemindersForTask(task);
  saveCloudState();
  saveSchedules();
  return { task, createdReminders };
}

function deactivateTaskChildReminders(eventId) {
  if (!eventId) return 0;
  let deactivated = 0;
  for (const s of schedules) {
    if (s.active && (s.parentEventId === eventId || String(s.id || "").startsWith(`${eventId}_`))) {
      s.active = false;
      deactivated++;
    }
  }
  return deactivated;
}

function updateOrCompleteAgendaTask({
  taskQuery = "",
  action = "complete",
  newDueDate = null,
  newDueTime = null,
  newTitle = null,
  newNotes = null,
}) {
  const rawQ = String(taskQuery || "").trim();
  const normQ = normalizeSearchKey(rawQ);
  const tasks = Array.isArray(cloudState.agendaTasks) ? cloudState.agendaTasks : [];

  // Buscar primero entre tareas pendientes no completadas
  let matchedTask = tasks.find(
    (t) =>
      !t.completed &&
      (t.id === rawQ ||
        (normQ &&
          (normalizeSearchKey(t.title).includes(normQ) ||
            normQ.includes(normalizeSearchKey(t.title)) ||
            normalizeSearchKey(t.notes || "").includes(normQ))))
  );

  // Si solo hay 1 tarea pendiente y el usuario dijo "esa tarea" / "la tarea" / vacío
  const pendingAll = tasks.filter((t) => !t.completed);
  if (!matchedTask && pendingAll.length === 1 && (!normQ || /^(tarea|compromiso|entrega|examen|parcial|exposicion)$/.test(normQ))) {
    matchedTask = pendingAll[0];
  }

  // Fallback a cualquier tarea aunque ya esté completada (por si la quiere reprogramar o borrar)
  if (!matchedTask && normQ) {
    matchedTask = tasks.find(
      (t) =>
        t.id === rawQ ||
        normalizeSearchKey(t.title).includes(normQ) ||
        normQ.includes(normalizeSearchKey(t.title))
    );
  }

  if (!matchedTask) {
    return {
      ok: false,
      error: rawQ
        ? `Señor Carlos, no encontré ninguna tarea en su agenda que coincida con '${rawQ}'.`
        : "Señor Carlos, por favor indíqueme el nombre de la tarea o compromiso que desea actualizar.",
    };
  }

  const cleanAction = String(action || "complete").toLowerCase().trim();

  if (cleanAction === "delete" || cleanAction === "eliminar" || cleanAction === "borrar") {
    const removedTitle = matchedTask.title;
    const removedReminders = deactivateTaskChildReminders(matchedTask.id);
    cloudState.agendaTasks = tasks.filter((t) => t.id !== matchedTask.id);
    saveCloudState();
    saveSchedules();
    return {
      ok: true,
      action: "delete",
      task: matchedTask,
      message: `Compromiso '${removedTitle}' eliminado de su agenda (${removedReminders} recordatorio(s) automático(s) cancelado(s)).`,
    };
  }

  if (cleanAction === "reschedule" || cleanAction === "reprogramar" || cleanAction === "update" || newDueDate) {
    if (newTitle && String(newTitle).trim()) matchedTask.title = String(newTitle).trim();
    if (newDueDate && String(newDueDate).trim()) matchedTask.dueDate = String(newDueDate).trim();
    if (newDueTime && String(newDueTime).trim()) matchedTask.dueTime = String(newDueTime).trim();
    if (newNotes !== null && newNotes !== undefined) matchedTask.notes = String(newNotes).trim();
    matchedTask.completed = false;
    matchedTask.updatedAt = new Date().toISOString();

    deactivateTaskChildReminders(matchedTask.id);
    // Eliminar entradas viejas inactivas con el mismo ID para que las nuevas se inserten limpias
    const childIds = new Set([`${matchedTask.id}_3d`, `${matchedTask.id}_1d`, `${matchedTask.id}_0d`]);
    for (let i = schedules.length - 1; i >= 0; i--) {
      if (schedules[i].parentEventId === matchedTask.id || childIds.has(schedules[i].id)) {
        schedules.splice(i, 1);
      }
    }
    const createdReminders = scheduleEscalatedRemindersForTask(matchedTask);
    saveCloudState();
    saveSchedules();
    const remsText = createdReminders.length > 0 ? createdReminders.join(", ") : "notificación el mismo día";
    return {
      ok: true,
      action: "reschedule",
      task: matchedTask,
      createdReminders,
      message: `Compromiso '${matchedTask.title}' reprogramado para el ${matchedTask.dueDate} a las ${matchedTask.dueTime}. Nuevos recordatorios activos: ${remsText}.`,
    };
  }

  // Acción por defecto: complete (marcar como completada)
  matchedTask.completed = true;
  matchedTask.completedAt = new Date().toISOString();
  const cancelledRems = deactivateTaskChildReminders(matchedTask.id);
  saveCloudState();
  saveSchedules();
  return {
    ok: true,
    action: "complete",
    task: matchedTask,
    message: `¡Excelente, Señor Carlos! He marcado '${matchedTask.title}' como completado en su agenda y desactivé sus ${cancelledRems} recordatorio(s) pendiente(s).`,
  };
}

// Consulta de tareas pendientes para responder a "¿tengo algo pendiente?"
function getPendingTasksSummary() {
  const { dateStr: todayStr } = getColombiaNowParts();
  const pending = cloudState.agendaTasks.filter((t) => !t.completed && t.dueDate >= todayStr);
  const overdue = cloudState.agendaTasks.filter((t) => !t.completed && t.dueDate && t.dueDate < todayStr);
  pending.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  overdue.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  if (pending.length === 0 && overdue.length === 0) {
    return "Señor Carlos, actualmente no tiene tareas ni compromisos pendientes registrados en su agenda.";
  }

  const sections = [];
  if (pending.length > 0) {
    const lines = pending.map((t) => {
      const diff = calculateDaysDifference(t.dueDate, todayStr);
      const whenStr = diff === 0 ? "¡Hoy!" : diff === 1 ? "Mañana" : `en ${diff} días (${t.dueDate})`;
      return `- **${t.title}**: para ${whenStr}${t.notes ? " [" + t.notes + "]" : ""}`;
    });
    sections.push(`Señor Carlos, tiene ${pending.length} compromiso(s) próximo(s) en su agenda:\n${lines.join("\n")}`);
  }
  if (overdue.length > 0) {
    const oLines = overdue.map((t) => `- ⚠️ **${t.title}** *(Vencida: ${t.dueDate})*`);
    sections.push(`⚠️ *Compromisos vencidos sin marcar como completados (${overdue.length}):*\n${oLines.join("\n")}`);
  }
  return sections.join("\n\n") + "\n\n¿Desea que marque alguna como completada o preparemos algo?";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- HERRAMIENTAS DECLARADAS PARA GEMINI EN LA NUBE ---
const CLOUD_TOOLS_DECLARATIONS = [
  {
    name: "get_weather",
    description: "Consulta el clima real en vivo de Riohacha, Hatonuevo o cualquier ciudad del mundo.",
    parameters: {
      type: "OBJECT",
      properties: {
        city: { type: "STRING", description: "Nombre de la ciudad o vacío para Riohacha y Hatonuevo." },
      },
    },
  },
  {
    name: "check_gmail",
    description: "Lee o busca correos en las bandejas de Gmail (Personal o Uniguajira).",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Filtro de búsqueda de Gmail (ej. 'is:unread', 'from:profesor')." },
        account: { type: "STRING", description: "'All', 'Personal' o 'Uniguajira'." },
      },
    },
  },
  {
    name: "send_or_reply_gmail",
    description: "Envía un correo nuevo, responde a un correo recibido o reenvía un correo desde la cuenta Personal o Institucional de Uniguajira.",
    parameters: {
      type: "OBJECT",
      properties: {
        to: { type: "STRING", description: "Dirección de correo del destinatario o nombre del remitente al que se responde." },
        subject: { type: "STRING", description: "Asunto del correo (opcional si es respuesta)." },
        body: { type: "STRING", description: "Cuerpo del mensaje con ortografía impecable." },
        account: { type: "STRING", description: "'Personal' o 'Uniguajira' (por defecto Personal, o Uniguajira si es tema de la universidad)." },
        isReply: { type: "BOOLEAN", description: "true si está respondiendo a un correo leído recientemente." },
      },
      required: ["body"],
    },
  },
  {
    name: "add_agenda_event",
    description: "Registra DE INMEDIATO una entrega, exposición, examen, parcial o tarea universitaria para una fecha 'YYYY-MM-DD' y programa los 3 recordatorios automáticos (3 días antes, 1 día antes y el mismo día).",
    parameters: {
      type: "OBJECT",
      properties: {
        title: { type: "STRING", description: "Título de la tarea o exposición." },
        dueDate: { type: "STRING", description: "Fecha en formato 'YYYY-MM-DD'." },
        dueTime: { type: "STRING", description: "Hora del día (ej. '07:00')." },
        notes: { type: "STRING", description: "Notas adicionales opcionales." },
      },
      required: ["title", "dueDate"],
    },
  },
  {
    name: "get_pending_tasks",
    description: "Consulta y resume todos los compromisos, tareas y exposiciones pendientes que el Señor Carlos tiene por hacer.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "update_or_complete_agenda_task",
    description:
      "Marca como completada ('complete'), reprograma ('reschedule') o elimina ('delete') una tarea, entrega, exposición o parcial de la agenda del Señor Carlos, cancelando o reprogramando automáticamente sus 3 recordatorios.",
    parameters: {
      type: "OBJECT",
      properties: {
        taskQuery: {
          type: "STRING",
          description: "Nombre o palabra clave de la tarea (ej. 'Física', 'Cálculo', 'Exposición').",
        },
        action: {
          type: "STRING",
          description: "'complete' (ya la terminó/entregó), 'reschedule' (cambió de fecha/hora) o 'delete' (borrar de la agenda).",
        },
        newDueDate: {
          type: "STRING",
          description: "Nueva fecha en formato 'YYYY-MM-DD' (solo si action es 'reschedule').",
        },
        newDueTime: {
          type: "STRING",
          description: "Nueva hora en formato 'HH:MM' (opcional para 'reschedule').",
        },
        newNotes: {
          type: "STRING",
          description: "Notas actualizadas opcionales.",
        },
      },
      required: ["taskQuery", "action"],
    },
  },
  {
    name: "get_scheduled_routines",
    description: "Consulta las rutinas y mensajes programados activos en la memoria de LILA.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "schedule_whatsapp_message",
    description:
      "Programa un recordatorio para el Señor Carlos (ej. 'recuérdame ir al gym a las 3 pm') o una rutina/mensaje programado a un contacto o grupo a una hora determinada.",
    parameters: {
      type: "OBJECT",
      properties: {
        target: {
          type: "STRING",
          description:
            "Si es un recordatorio para el Señor Carlos ('recuérdame...', 'avísame...'), pon 'Carlos' o 'lila_group'. Si es para otra persona o grupo, pon su nombre (ej. Paula, Pechy, Nelly, Perla, Cuarto gamer).",
        },
        message: { type: "STRING", description: "Texto del recordatorio o instrucción de saludo a enviar." },
        time: { type: "STRING", description: "Hora en formato 24h HH:MM (ej. '07:00', '15:00', '18:30')." },
        specificDate: { type: "STRING", description: "Fecha opcional YYYY-MM-DD." },
        recurring: { type: "BOOLEAN", description: "true solo si dijo 'todos los días'; false si es una sola vez." },
        useAI: { type: "BOOLEAN", description: "false si es un recordatorio o mensaje dictado; true si pidió redactar un saludo." },
      },
      required: ["message", "time"],
    },
  },
  {
    name: "pause_or_cancel_routine",
    description:
      "Salta el envío de una rutina SOLO POR HOY (skipTodayOnly: true), pausa hasta cierta fecha (pauseUntil: 'YYYY-MM-DD'), elimina duplicados dejando solo una (deduplicateOnly: true) o cancela definitivamente rutinas por ID, contacto o palabra clave del mensaje (ej. 'spotify').",
    parameters: {
      type: "OBJECT",
      properties: {
        target: { type: "STRING", description: "Contacto o parentesco (ej. 'mamá', 'Paula'), ID de rutina o palabra clave del mensaje (ej. 'spotify')." },
        routineId: { type: "STRING", description: "ID exacto (o varios IDs separados por coma) obtenidos con get_scheduled_routines." },
        messageKeyword: { type: "STRING", description: "Palabra clave dentro del texto del recordatorio/rutina (ej. 'spotify', 'pago')." },
        deduplicateOnly: { type: "BOOLEAN", description: "true si el usuario pidió borrar SOLO las rutinas duplicadas/repetidas dejando una activa." },
        skipTodayOnly: { type: "BOOLEAN", description: "true si pidió NO escribirle hoy ('no le escribas hoy a mi mamá') pero mantener la rutina para los días siguientes." },
        pauseUntil: { type: "STRING", description: "Fecha opcional 'YYYY-MM-DD' hasta la cual pausar." },
      },
    },
  },
  {
    name: "add_note_to_next_routine",
    description:
      "Agrega un encargo o nota especial para que se incluya de forma natural en el PRÓXIMO saludo automático de una rutina (ej. 'mañana cuando le escribas a mi mamá recuérdale traerme el perfume').",
    parameters: {
      type: "OBJECT",
      properties: {
        target: { type: "STRING", description: "Contacto de la rutina (ej. 'mamá', 'Paula', 'Pechy')." },
        extraNote: { type: "STRING", description: "Nota o encargo a incluir en el próximo saludo (ej. 'recordarle que me traiga el perfume')." },
      },
      required: ["target", "extraNote"],
    },
  },
  {
    name: "save_contact_or_relationship",
    description:
      "Aprende y guarda permanentemente en MongoDB quién es un familiar/apodo (ej. 'mi prima es Vero') o registra el número de teléfono de un contacto nuevo.",
    parameters: {
      type: "OBJECT",
      properties: {
        relationshipOrAlias: { type: "STRING", description: "Parentesco o apodo (ej. 'prima', 'tía', 'novia', 'mejor amigo') o vacío si solo guarda nombre." },
        contactName: { type: "STRING", description: "Nombre de la persona (ej. 'Vero', 'Nelly')." },
        phoneNumber: { type: "STRING", description: "Número de celular opcional si el Señor Carlos lo indicó." },
      },
      required: ["contactName"],
    },
  },
  {
    name: "list_or_search_contacts",
    description:
      "Busca un contacto o grupo en la agenda sincronizada de WhatsApp de LILA, o lista todos los contactos y grupos que LILA ya conoce.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Nombre opcional a buscar (o vacío para listar todos los contactos y grupos conocidos)." },
      },
    },
  },
  {
    name: "get_chat_history",
    description:
      "Consulta los mensajes recibidos recientemente en WhatsApp de un contacto (ej. mamá, Perla, Eimar) o de un grupo para recordar qué dijeron o hacer un resumen.",
    parameters: {
      type: "OBJECT",
      properties: {
        contactOrGroup: { type: "STRING", description: "Nombre del contacto o grupo a consultar (o vacío para ver todos los recientes)." },
        limit: { type: "NUMBER", description: "Cantidad de mensajes a recuperar (por defecto 15)." },
      },
    },
  },
  {
    name: "delegate_conversation",
    description:
      "Inicia una conversación delegada con un contacto: LILA le escribe la pregunta o mensaje indicado, queda escuchando su respuesta automáticamente y le informa al Señor Carlos lo que responda.",
    parameters: {
      type: "OBJECT",
      properties: {
        target: { type: "STRING", description: "Nombre del contacto con quien hablar (ej. 'Eimar', 'Perla', 'Mamá')." },
        initialMessage: { type: "STRING", description: "Primer mensaje que LILA le enviará de inmediato." },
        objective: { type: "STRING", description: "Qué información o acuerdo debe conseguir LILA en esa charla." },
      },
      required: ["target", "initialMessage", "objective"],
    },
  },
  {
    name: "set_busy_mode",
    description:
      "Activa o desactiva el Modo No Molestar / Modo Ocupado / Secretario Inteligente de LILA (con regla de 35s, prioridad Familia VIP, silencio de voz en el portátil, cero spam en grupos y detector de urgencias).",
    parameters: {
      type: "OBJECT",
      properties: {
        active: { type: "BOOLEAN", description: "true para activar el Modo No Molestar / Modo Ocupado; false para desactivarlo." },
        reason: { type: "STRING", description: "Motivo (ej. 'en modo no molestar', 'durmiendo', 'en el gimnasio', 'en clase de Física', 'estudiando')." },
        durationMinutes: { type: "NUMBER", description: "Duración opcional en minutos (ej. 120 para 2 horas) tras la cual se apaga solo." },
      },
      required: ["active"],
    },
  },
  {
    name: "get_daily_briefing",
    description:
      "Genera y entrega el Informe Ejecutivo Matutino / Resumen del Día para el Señor Carlos (clima en Riohacha y Hatonuevo, tareas pendientes de la agenda, correos importantes y estado de rutinas).",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "execute_on_laptop",
    description:
      "Envía una orden remota desde WhatsApp hacia LILA Desk (el portátil Windows del Señor Carlos) para controlar música, consultar batería/CPU, crear documentos Word/Excel/PDF o ejecutar acciones locales en su PC.",
    parameters: {
      type: "OBJECT",
      properties: {
        command: {
          type: "STRING",
          description: "Instrucción exacta que LILA Desk debe ejecutar en el portátil (ej. 'pausa la música', 'dime en cuánto está la batería', 'apaga el portátil'). Para apagar/reiniciar/suspender, DEBE pedir confirmación primero al Señor Carlos y solo pasar confirmed=true cuando él confirme.",
        },
        confirmed: {
          type: "BOOLEAN",
          description: "true ÚNICAMENTE después de que el Señor Carlos confirmó explícitamente una orden de energía (apagar/reiniciar/suspender).",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "send_to_laptop_clipboard",
    description:
      "Envía un texto o enlace directamente al portapapeles de Windows del portátil (LILA Desk) en tiempo real para que el Señor Carlos solo presione Ctrl+V.",
    parameters: {
      type: "OBJECT",
      properties: {
        text: { type: "STRING", description: "Texto o enlace exacto a copiar en el portapapeles de Windows." },
      },
      required: ["text"],
    },
  },
  {
    name: "search_web_live",
    description:
      "Busca información actualizada en tiempo real en Google/Internet ÚNICAMENTE para noticias recientes, clima, precios actuales, partidos o eventos recientes/futuros. NO la uses para conocimiento general estable (películas pasadas, historia, ciencia básica, definiciones o matemáticas).",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Consulta a buscar en tiempo real en Google." },
      },
      required: ["query"],
    },
  },
  {
    name: "send_whatsapp_message",
    description: "Envía un mensaje de WhatsApp inmediatamente a un contacto individual o a un grupo de WhatsApp.",
    parameters: {
      type: "OBJECT",
      properties: {
        target: { type: "STRING", description: "Contacto (ej. Paula, Pechy, Nelly, Perla), nombre del grupo (ej. Cuarto gamer) o número." },
        message: { type: "STRING", description: "Texto a enviar." },
      },
      required: ["target", "message"],
    },
  },
  {
    name: "record_finance_transaction",
    description:
      "Registra en MongoDB Atlas un gasto, pago, transferencia o ingreso ÚNICAMENTE cuando el Señor Carlos pida anotar o reporte explícitamente una transacción real (ej. 'gasté 20.000 en almuerzo', 'pagué 50 mil', 'anota este gasto', 'me transfirieron 100 mil'). Si solo pide un cálculo matemático o dividir una cuenta ('divide eso entre dos'), responde el cálculo normalmente SIN invocar esta herramienta.",
    parameters: {
      type: "OBJECT",
      properties: {
        amount: {
          type: "STRING",
          description: "Monto en pesos colombianos (ej. '20000', '$20.000', '50 mil').",
        },
        description: {
          type: "STRING",
          description: "Concepto o motivo del movimiento (ej. 'Almuerzo', 'Transporte', 'Transferencia a Pechy').",
        },
        to: {
          type: "STRING",
          description: "Destinatario o lugar opcional (ej. 'Pechy', 'Restaurante', 'Uniguajira').",
        },
        type: {
          type: "STRING",
          description: "'gasto' (por defecto) o 'ingreso'.",
        },
        category: {
          type: "STRING",
          description: "Categoría opcional: 'alimentacion', 'transporte', 'familia', 'universidad', 'otros'.",
        },
      },
      required: ["amount", "description"],
    },
  },
  {
    name: "get_finances_summary",
    description: "Consulta el historial y balance totalizado de movimientos financieros, gastos, transferencias o pagos de Nequi guardados en la base de datos.",
    parameters: {
      type: "OBJECT",
      properties: {
        period: {
          type: "STRING",
          description: "Período opcional a consultar: 'today' (hoy), 'week' (últimos 7 días), 'month' (este mes) o 'all' (todos, por defecto).",
        },
      },
    },
  },
  {
    name: "delete_or_edit_finance_transaction",
    description:
      "Elimina o edita un movimiento financiero (gasto o ingreso) registrado previamente si el Señor Carlos indica que lo anotó mal o desea corregirlo/borrarlo.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          description: "'delete' para eliminar el movimiento o 'edit' para actualizar monto, descripción o tipo.",
        },
        query: {
          type: "STRING",
          description: "Descripción, palabra clave o monto aproximado del movimiento a localizar (si se omite, toma el más reciente).",
        },
        newAmount: {
          type: "NUMBER",
          description: "Nuevo monto en COP (solo para action='edit').",
        },
        newDescription: {
          type: "STRING",
          description: "Nueva descripción (solo para action='edit').",
        },
        newType: {
          type: "STRING",
          description: "Nuevo tipo: 'expense' o 'income' (solo para action='edit').",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "diagnose_and_repair_system",
    description:
      "Ejecuta un autodiagnóstico profundo en vivo de WhatsApp (incluyendo reconexión automática si está 'disconnected'), MongoDB Atlas, memoria RAM de Render, llaves Signal, Modo No Molestar, rutinas y correos. Si applyFix es true, LILA se auto-repara en caliente (reconecta WhatsApp y MongoDB, limpia caché y repara contactos).",
    parameters: {
      type: "OBJECT",
      properties: {
        applyFix: {
          type: "BOOLEAN",
          description: "true para auto-reparar de inmediato (reconectar WhatsApp si está caído, reconectar MongoDB, limpiar cachés y corregir contactos); false si solo pide ver el diagnóstico sin reparar.",
        },
      },
    },
  },
  {
    name: "manage_unified_memory",
    description:
      "Guarda, consulta, lista u olvida recuerdos personales permanentes del Señor Carlos en el Cerebro Único MongoDB (compartido en tiempo real entre WhatsApp/Telegram y el portátil LILA Desk). Úsala siempre que diga 'recuerda que...', 'qué recuerdas de...', 'olvida que...'.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          description: "'save' (guardar recuerdo), 'recall' (buscar recuerdo), 'list' (listar todos), 'delete' (borrar un recuerdo).",
        },
        key: {
          type: "STRING",
          description: "Clave o tema corto del recuerdo (ej. 'profesor_redes', 'color_favorito', 'clave_wifi').",
        },
        value: {
          type: "STRING",
          description: "Dato exacto a recordar (solo para action='save').",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "manage_quick_notes",
    description:
      "Crea, lista o elimina notas rápidas 24/7 del Señor Carlos (visibles en su app LILA Mobile). Úsala cuando diga 'anota en notas rápidas...', 'qué notas tengo...', 'borra la nota de...'.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          description: "'add' (guardar nueva nota rápida), 'list' (listar notas), 'delete' (borrar nota que coincida con text).",
        },
        text: {
          type: "STRING",
          description: "Texto de la nota a guardar o palabra clave de la nota a borrar.",
        },
        category: {
          type: "STRING",
          description: "Categoría opcional (ej. 'Universidad', 'Personal', 'General').",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "manage_university_schedule",
    description:
      "Guarda, lista o elimina clases del horario universitario del Señor Carlos (puede usarse tras leer una foto del horario o por voz/texto).",
    parameters: {
      type: "OBJECT",
      properties: {
        action: { type: "STRING", description: "'add', 'list', 'delete' o 'clear'." },
        subject: { type: "STRING", description: "Nombre de la materia (ej. 'Estadística II')." },
        day: { type: "STRING", description: "Día de la semana en español: lunes, martes, miercoles, jueves, viernes, sabado." },
        startTime: { type: "STRING", description: "Hora de inicio en formato 24h HH:MM (ej. '07:00')." },
        endTime: { type: "STRING", description: "Hora de fin en formato 24h HH:MM (ej. '09:00')." },
        room: { type: "STRING", description: "Bloque y salón opcional (ej. 'Bloque B - Salón 204')." },
      },
      required: ["action"],
    },
  },
  {
    name: "manage_university_groups",
    description:
      "Registra, lista o quita grupos de WhatsApp académicos de la universidad para que LILA vigile cancelaciones de clase, cambios de salón o parciales.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: { type: "STRING", description: "'add', 'list' o 'delete'." },
        groupName: { type: "STRING", description: "Nombre del grupo de WhatsApp (ej. 'Estadística II')." },
        professorHint: { type: "STRING", description: "Nombre o número opcional del profesor." },
      },
      required: ["action"],
    },
  },
  {
    name: "manage_context_reminders",
    description:
      "Guarda, lista o borra recordatorios por contexto ('antes de dormir', 'al despertar' o 'al llegar a un lugar' como Universidad, Pensión, Gym, Casa de mi mamá, Casa de mi abuela) para el Señor Carlos.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: { type: "STRING", description: "'add', 'list' o 'delete'." },
        trigger: { type: "STRING", description: "'before_sleep' (antes de dormir), 'on_wake' (al despertar) o 'on_arrive_place' (al llegar a un lugar)." },
        placeName: { type: "STRING", description: "Nombre del lugar si trigger='on_arrive_place' (ej. 'Universidad', 'Pensión', 'Casa de mi abuela')." },
        text: { type: "STRING", description: "Texto del recordatorio." },
      },
      required: ["action"],
    },
  },
  {
    name: "schedule_android_alarm",
    description:
      "Programa una alarma real en el celular Android del Señor Carlos (a través de LILA Mobile) con respaldo anti-quedarse-dormido opcional. Si pide 'en X minutos', usa inMinutes para precisión exacta.",
    parameters: {
      type: "OBJECT",
      properties: {
        hour: { type: "INTEGER", description: "Hora en formato 24h (0 a 23). Opcional si se usa inMinutes." },
        minute: { type: "INTEGER", description: "Minuto (0 a 59). Opcional si se usa inMinutes." },
        inMinutes: { type: "INTEGER", description: "Minutos desde ahora si el usuario dice 'en 3 minutos' o 'en 20 minutos'." },
        label: { type: "STRING", description: "Etiqueta corta (ej. 'Gym', 'Clase Estadística')." },
        backupEscalation: { type: "BOOLEAN", description: "true para activar respaldo anti-quedarse-dormido (+8 y +15 min)." },
      },
      required: [],
    },
  },
  {
    name: "whatsapp_chat_action",
    description:
      "Reacciona con un emoji al último mensaje de un chat de WhatsApp o marca el chat como leído.",
    parameters: {
      type: "OBJECT",
      properties: {
        action: { type: "STRING", description: "'react' (reaccionar con emoji) o 'mark_read' (marcar como leído)." },
        target: { type: "STRING", description: "Nombre del contacto o grupo (ej. 'Paula', 'Cuarto Gamer')." },
        emoji: { type: "STRING", description: "Emoji para reaccionar si action='react' (ej. '👍', '❤️', '😂')." },
      },
      required: ["action", "target"],
    },
  },
  {
    name: "get_deleted_messages",
    description:
      "Consulta los mensajes recientes que alguien envió y borró ('Eliminaste este mensaje') en WhatsApp.",
    parameters: {
      type: "OBJECT",
      properties: {
        senderFilter: { type: "STRING", description: "Nombre opcional del contacto o grupo." },
      },
      required: [],
    },
  },
  {
    name: "send_laptop_screenshot_whatsapp",
    description:
      "Toma una captura de pantalla del portátil Windows (LILA Desk) y la envía como imagen real a un contacto o grupo de WhatsApp.",
    parameters: {
      type: "OBJECT",
      properties: {
        target: { type: "STRING", description: "Nombre del contacto o grupo destinatario (ej. 'Paula', 'Cuarto Gamer')." },
        caption: { type: "STRING", description: "Texto opcional que acompaña la captura." },
      },
      required: ["target"],
    },
  },
];

function getMemoryAndUptimeSummary() {
  const mem = process.memoryUsage();
  const rssMb = Math.round(mem.rss / (1024 * 1024));
  const heapMb = Math.round(mem.heapUsed / (1024 * 1024));
  const uptimeMins = Math.floor((Date.now() - serverStartedAt) / 60000);
  const hours = Math.floor(uptimeMins / 60);
  const mins = uptimeMins % 60;
  return { rssMb, heapMb, uptimeStr: hours > 0 ? `${hours}h ${mins}m` : `${mins}m` };
}

function purgeStaleRamCaches() {
  const now = Date.now();
  let purged = 0;
  for (const [k, ts] of busyAutoRepliedAt.entries()) {
    if (now - ts > 3 * 60 * 60 * 1000) {
      busyAutoRepliedAt.delete(k);
      purged++;
    }
  }
  for (const [k, ts] of busyUrgentRepliedAt.entries()) {
    if (now - ts > 2 * 60 * 60 * 1000) {
      busyUrgentRepliedAt.delete(k);
      purged++;
    }
  }
  for (const [k, ts] of lastOwnerManualMessageByJid.entries()) {
    if (now - ts > 60 * 60 * 1000) {
      lastOwnerManualMessageByJid.delete(k);
      purged++;
    }
  }
  for (const [k, rec] of guestRateLimitMap.entries()) {
    if (now - (rec?.windowStart || 0) > 2 * 60 * 60 * 1000) {
      guestRateLimitMap.delete(k);
      purged++;
    }
  }
  for (const [k, del] of activeDelegatedChats.entries()) {
    if (del?.expiresAt && now > del.expiresAt) {
      activeDelegatedChats.delete(k);
      persistDelegatedChatToMongo(k, null).catch(() => {});
      purged++;
    }
  }
  // Expirar comandos remotos a LILA Desk (>15 min sin respuesta) y avisar si el portátil está apagado
  for (let i = pendingDeskCommands.length - 1; i >= 0; i--) {
    const c = pendingDeskCommands[i];
    if (c?.expiresAt && now > c.expiresAt) {
      pendingDeskCommands.splice(i, 1);
      purged++;
      const alertTxt = `⏱️ Señor Carlos, la orden remota para su portátil ("${c.command}") expiró tras 15 minutos sin respuesta. Parece que el portátil está apagado o desconectado.`;
      if (typeof notifyOwnerOnAllChannels === "function") {
        notifyOwnerOnAllChannels(alertTxt).catch(() => {});
      } else if (cloudState.lilaGroupJid && typeof safeSendMessage === "function") {
        safeSendMessage(cloudState.lilaGroupJid, { text: alertTxt }).catch(() => {});
      }
    }
  }
  // Limitar conversaciones en chatHistoryByJid a máximo 18 chats activos para mantener baja la RAM en Render
  if (chatHistoryByJid.size > 18) {
    const keys = [...chatHistoryByJid.keys()];
    for (const oldKey of keys.slice(0, keys.length - 18)) {
      chatHistoryByJid.delete(oldKey);
      purged++;
    }
  }
  return purged;
}

async function autoHealWhatsApp(origin = "manual", waitForOpenMs = 10000, forceRestart = false) {
  if (!forceRestart && connectionStatus === "connected" && sock) {
    return { ok: true, status: "connected", detail: "WhatsApp ya estaba conectado y operativo." };
  }
  if (!forceRestart && connectionStatus === "qr_ready") {
    return {
      ok: false,
      status: "qr_ready",
      detail: "WhatsApp cerró la sesión desde el teléfono y requiere escanear un nuevo código QR en /qr.",
    };
  }

  console.log(`[LILA AutoHeal] 🛠️ Iniciando auto-reparación de WhatsApp (origen: ${origin}, force: ${forceRestart}, estado: ${connectionStatus}, último código: ${lastDisconnectCode})`);
  if (forceRestart && sock) {
    try {
      sock.ev.removeAllListeners();
      sock.ws?.close?.();
      sock.end?.();
    } catch (_) {}
    sock = null;
    connectionStatus = "disconnected";
  }

  // 1. Verificar que creds.json exista en disco; si falta, restaurarlo desde MongoDB Atlas
  const credsPath = path.join(AUTH_FOLDER, "creds.json");
  if (!fs.existsSync(credsPath) && isMongoConnected && mongoDb) {
    await restoreAuthFromMongo().catch(() => {});
  }

  // 2. Forzar reinicio limpio del socket de WhatsApp
  reconnectAttempts = 0;
  isStartingWhatsApp = false;
  try {
    await startWhatsApp();
  } catch (err) {
    console.error("[LILA AutoHeal] Error en intento de reconexión:", err.message);
    scheduleWhatsAppReconnect(8000, "autoheal_retry");
  }

  // 3. Esperar brevemente para confirmar en vivo si el socket alcanzó 'connected'
  const deadline = Date.now() + waitForOpenMs;
  while (Date.now() < deadline) {
    if (connectionStatus === "connected") {
      return {
        ok: true,
        status: "connected",
        detail: `WhatsApp reconectado exitosamente en caliente (+${connectedNumber || OWNER_PHONE}).`,
      };
    }
    if (connectionStatus === "qr_ready") {
      return {
        ok: false,
        status: "qr_ready",
        detail: "Se requiere vincular nuevamente el teléfono escaneando el código QR en /qr.",
      };
    }
    await sleep(600);
  }

  return {
    ok: false,
    status: connectionStatus,
    detail: `Reconexión de WhatsApp lanzada en segundo plano (estado actual: ${connectionStatus}, último código: ${lastDisconnectCode || "ninguno"}). El vigilante automático seguirá reintentando cada 60s.`,
  };
}

async function runSelfDiagnosticAndRepair(applyFix = false) {
  const issues = [];
  const fixesApplied = [];

  // 0.1 Revisar salud de MongoDB Atlas
  if (!isMongoConnected && MongoClient && MONGODB_URI) {
    issues.push("MongoDB Atlas figuraba desconectado.");
    if (applyFix) {
      await initMongo();
      if (isMongoConnected) {
        await loadStateFromMongo().catch(() => {});
        fixesApplied.push("Conexión con MongoDB Atlas restablecida en caliente ✅.");
      } else {
        fixesApplied.push("Se intentó reconectar MongoDB Atlas pero el clúster aún no responde; se reintentará automáticamente.");
      }
    }
  }

  // 0.2 Revisar salud de WhatsApp (o forzar reciclaje limpio de socket zombi cuando applyFix === true)
  const isDisconnected = connectionStatus !== "connected" && (connectionStatus !== "initializing" || Date.now() - serverStartedAt > 25000);
  if (isDisconnected) {
    issues.push(
      `WhatsApp se encuentra en estado '${connectionStatus}'${lastDisconnectCode ? ` (último código de cierre: ${lastDisconnectCode})` : ""}.`
    );
    if (applyFix) {
      const healRes = await autoHealWhatsApp("diagnose_and_repair", 10000, true);
      fixesApplied.push(healRes.detail);
    }
  } else if (applyFix && connectionStatus === "connected" && Date.now() - serverStartedAt > 60000) {
    const healRes = await autoHealWhatsApp("manual_force_refresh", 10000, true);
    fixesApplied.push(`Socket de WhatsApp reciclado preventivamente en caliente (${healRes.status}).`);
  }

  // 0.3 Limpieza preventiva de cachés en RAM si el consumo supera 220 MB o se solicitó reparación
  const memBefore = getMemoryAndUptimeSummary();
  if (memBefore.rssMb > 220 || applyFix) {
    const purged = purgeStaleRamCaches();
    if (purged > 0 && applyFix) {
      fixesApplied.push(`Liberadas ${purged} entradas antiguas de caché en RAM (uso actual: ${getMemoryAndUptimeSummary().rssMb} MB / 512 MB).`);
    }
  }

  // 1. Revisar sesiones Signal y canal LID de Mamá
  if (
    MOM_LID_JID &&
    (cloudState.learnedContacts["paula"] !== MOM_LID_JID ||
      cloudState.learnedContacts["pechy"] !== MOM_LID_JID ||
      cloudState.learnedContacts["mamá"] !== MOM_LID_JID)
  ) {
    issues.push(
      `El contacto de Mamá (Paula/Pechy) apuntaba al formato antiguo (@s.whatsapp.net) en vez de su canal cifrado activo LID (${MOM_LID_JID}).`
    );
    if (applyFix) {
      cloudState.learnedContacts["paula"] = MOM_LID_JID;
      cloudState.learnedContacts["pechy"] = MOM_LID_JID;
      cloudState.learnedContacts["mamá"] = MOM_LID_JID;
      cloudState.learnedContacts["mama"] = MOM_LID_JID;
      await saveCloudState(true);
      fixesApplied.push(`Canal de Mamá migrado a su sesión Signal LID verificada (${MOM_LID_JID}).`);
    }
  }

  // 1.5 Reparar contactos aprendidos cuyos canales @lid o @g.us fueron convertidos por error a @s.whatsapp.net e indexar nombres sin emojis
  let repairedContactsCount = 0;
  if (cloudState.learnedContacts["."] === "105153885659196" || cloudState.learnedContacts["."] === "105153885659196@lid" || cloudState.learnedContacts["."]) {
    delete cloudState.learnedContacts["."];
    repairedContactsCount++;
  }
  if (cloudState.learnedContacts["nelly"] !== "105153885659196@lid") {
    cloudState.learnedContacts["nelly"] = "105153885659196@lid";
    cloudState.learnedContacts["hermana nelly"] = "105153885659196@lid";
    repairedContactsCount++;
  }
  if (cloudState.learnedContacts["perla"] !== "25568108142740@lid") {
    cloudState.learnedContacts["perla"] = "25568108142740@lid";
    cloudState.learnedContacts["hermana perla"] = "25568108142740@lid";
    repairedContactsCount++;
  }
  for (const [cKey, cVal] of Object.entries({ ...(cloudState.learnedContacts || {}) })) {
    const fixedJid = sanitizeAndFormatJid(cVal);
    if (fixedJid && fixedJid !== cVal) {
      issues.push(`El contacto/grupo '${cKey}' tenía formato '${cVal}' en lugar de '${fixedJid}'.`);
      if (applyFix) {
        cloudState.learnedContacts[cKey] = fixedJid;
        repairedContactsCount++;
      }
    }
    if (applyFix && fixedJid) {
      if (learnContactEntry(cKey, fixedJid, false)) {
        repairedContactsCount++;
      }
    }
  }
  if (applyFix && repairedContactsCount > 0) {
    await saveCloudState(true);
    fixesApplied.push(`Saneados e indexados sin emojis ${repairedContactsCount} canales de contactos (@lid / @g.us).`);
  }
  for (const s of schedules) {
    if (!s.active) continue;
    if (MOM_PHONE_DIGITS && String(s.target).includes(MOM_PHONE_DIGITS) && s.target !== MOM_LID_JID) {
      issues.push(`La rutina '${s.contactName}' (${s.time}) usaba el identificador antiguo '${s.target}' en vez de '${MOM_LID_JID}'.`);
      if (applyFix) {
        s.target = MOM_LID_JID;
        fixesApplied.push(`Rutina '${s.contactName}' (${s.time}) actualizada al canal LID '${MOM_LID_JID}'.`);
      }
    } else if (!toWhatsAppJid(s.target) && !isSelfOrOwnerTarget(s.target)) {
      issues.push(`La rutina '${s.message}' (${s.time}) tiene un destinatario no resuelto ('${s.target}').`);
      if (applyFix) {
        s.target = "lila_group";
        fixesApplied.push(`Rutina '${s.message}' redirigida al grupo oficial LILA.`);
      }
    }
  }
  // 2.5 Detectar y limpiar rutinas activas duplicadas
  const dupCheck = deduplicateActiveSchedules(schedules, "", !applyFix);
  if (dupCheck.removedCount > 0) {
    issues.push(`Se detectaron ${dupCheck.removedCount} rutina(s) activa(s) duplicada(s) (${dupCheck.removedIds.join(", ")}).`);
    if (applyFix) {
      fixesApplied.push(`Eliminadas ${dupCheck.removedCount} rutina(s) duplicada(s), conservando 1 copia activa.`);
    }
  }
  if (applyFix && fixesApplied.length > 0) {
    await saveSchedules(true);
  }

  // 3. Revisar archivos de sesión Signal estancados en disco/MongoDB
  try {
    if (fs.existsSync(AUTH_FOLDER) && MOM_PHONE_DIGITS) {
      const staleFiles = fs.readdirSync(AUTH_FOLDER).filter((f) => f.startsWith(`session-${MOM_PHONE_DIGITS}.`));
      if (staleFiles.length > 0) {
        issues.push(
          `Se detectaron ${staleFiles.length} archivos de sesión Signal antiguos (${staleFiles.join(", ")}) con PreKey pendiente que causaban el aviso 'Esperando mensaje'.`
        );
        if (applyFix) {
          for (const sf of staleFiles) {
            try {
              fs.unlinkSync(path.join(AUTH_FOLDER, sf));
            } catch (_) {}
          }
          if (isMongoConnected && mongoDb) {
            await mongoDb.collection("whatsapp_auth").deleteMany({
              fileName: { $regex: new RegExp(`^session-${MOM_PHONE_DIGITS}\\.`) },
            });
          }
          fixesApplied.push(`Eliminados ${staleFiles.length} archivos de sesión Signal obsoletos en disco y MongoDB Atlas.`);
        }
      }
    }
  } catch (_) {}

  const memNow = getMemoryAndUptimeSummary();
  const busySummary = cloudState.busyMode?.active
    ? `ACTIVO (${cloudState.busyMode.reason || "ocupado"}, ${cloudState.busyMode.handledCount || 0} chat(s) privado(s) atendido(s))`
    : "Inactivo";

  const statusHeader =
    `📊 *Autodiagnóstico de LILA Cloud:*\n` +
    `- MongoDB Atlas: ${isMongoConnected ? "Conectado ✅" : "Desconectado ⚠️"}\n` +
    `- WhatsApp Signal: ${connectionStatus}${connectedNumber ? ` (+${connectedNumber})` : ""}${lastDisconnectCode && connectionStatus !== "connected" ? ` [código ${lastDisconnectCode}]` : ""}\n` +
    `- Modo No Molestar: ${busySummary}\n` +
    `- Memoria Render: ${memNow.rssMb} MB / 512 MB (Activo hace ${memNow.uptimeStr})\n` +
    `- Gmail OAuth: Personal (${cloudState.gmailOAuth?.Personal ? "✅" : "⚠️"}) | Uniguajira (${cloudState.gmailOAuth?.Uniguajira ? "✅" : "⚠️"})\n` +
    `- Rutinas activas: ${schedules.filter((s) => s.active).length}`;

  if (issues.length === 0) {
    return `${statusHeader}\n\nTodo el sistema de WhatsApp, MongoDB, memoria y contactos se encuentra en perfecto estado sin anomalías.`;
  }

  if (!applyFix) {
    return (
      `${statusHeader}\n\n⚠️ *Problemas detectados (${issues.length}):*\n` +
      issues.map((i, idx) => `${idx + 1}. ${i}`).join("\n") +
      `\n\n💡 *Auto-reparación lista:* Puedo reconectar y corregir estos puntos en caliente ahora mismo. ¿Me confirma para aplicarlo de una vez, Señor Carlos?`
    );
  }

  return (
    `${statusHeader}\n\n✅ *Auto-reparación ejecutada (${fixesApplied.length} acciones):*\n` +
    fixesApplied.map((f, idx) => `${idx + 1}. ${f}`).join("\n")
  );
}

function findMatchingEmailContext(targetHint = "") {
  const list = Array.isArray(cloudState.recentFetchedEmails) ? cloudState.recentFetchedEmails : [];
  const hint = String(targetHint || "").toLowerCase().trim();
  if (hint) {
    const matched = list.find(
      (e) =>
        (e.from && e.from.toLowerCase().includes(hint)) ||
        (e.emailAddress && e.emailAddress.toLowerCase().includes(hint)) ||
        (e.subject && e.subject.toLowerCase().includes(hint))
    );
    if (matched) return matched;
  }
  return cloudState.lastEmailContext || list[0] || null;
}

async function executeCloudToolCall(name, args, context = {}) {
  switch (name) {
    case "diagnose_and_repair_system":
      return await runSelfDiagnosticAndRepair(Boolean(args?.applyFix));
    case "record_finance_transaction": {
      const entry = await recordFinanceTransaction({
        from: "Señor Carlos",
        to: args?.to || args?.description || "General",
        amount: args?.amount,
        type: args?.type || "gasto",
        category: args?.category || "general",
        description: args?.description || "",
        rawText: `${args?.type || "gasto"}: ${args?.amount} - ${args?.description || ""}`,
        source: "whatsapp",
      });
      if (!entry) return "No se pudo registrar el movimiento financiero.";
      return `Movimiento financiero registrado en MongoDB Atlas: *${entry.type.toUpperCase()}* de *${entry.amount}* (${entry.description || entry.to}) el ${entry.dateStr}.`;
    }
    case "get_finances_summary": {
      const period = String(args?.period || "all").toLowerCase().trim();
      const { dateStr: todayStr } = getColombiaNowParts();
      let minDateStr = null;
      if (period === "today" || period === "hoy") {
        minDateStr = todayStr;
      } else if (period === "week" || period === "semana") {
        minDateStr = addDaysToDateStr(todayStr, -7);
      } else if (period === "month" || period === "mes") {
        minDateStr = todayStr.slice(0, 7) + "-01";
      }

      let docs = [];
      if (isMongoConnected && mongoDb) {
        try {
          const col = mongoDb.collection("finances");
          const query = minDateStr ? { dateStr: { $gte: minDateStr } } : {};
          docs = await col.find(query).sort({ timestamp: -1 }).limit(100).toArray();
        } catch (err) {
          console.error("Error consultando finanzas en MongoDB:", err.message);
        }
      }
      if ((!docs || docs.length === 0) && Array.isArray(cloudState.recentFinances)) {
        docs = [...cloudState.recentFinances]
          .filter((d) => !minDateStr || String(d.dateStr || d.timestamp || "") >= minDateStr)
          .reverse()
          .slice(0, 30);
      }
      if (!docs || docs.length === 0) {
        return "Señor Carlos, aún no hay movimientos financieros ni gastos registrados para este período.";
      }

      let totalExpenses = 0;
      let totalIncome = 0;
      for (const d of docs) {
        const val = typeof d.numericAmount === "number" && d.numericAmount > 0 ? d.numericAmount : parseColombianAmount(d.amount);
        if (d.type === "ingreso") totalIncome += val;
        else totalExpenses += val;
      }

      const lines = docs.slice(0, 12).map((d) => {
        const dateLabel = d.dateStr || (d.timestamp || "").split("T")[0] || "";
        const sign = d.type === "ingreso" ? "🟢 +" : "🔴 -";
        return `${sign}${d.amount} ➔ ${d.to}${d.description && d.description !== d.to ? ` (${d.description})` : ""} [${dateLabel}]`;
      });

      const totalsLine =
        `\n\n📊 *Balance del período (${docs.length} mov.):*\n` +
        `• Total gastos: *${formatColombianPesos(totalExpenses)}*\n` +
        (totalIncome > 0 ? `• Total ingresos: *${formatColombianPesos(totalIncome)}*\n` : "");

      return `Últimos movimientos financieros registrados:\n` + lines.join("\n") + totalsLine.trimEnd();
    }
    case "get_weather":
      return await getWeatherLive(args?.city || "");
    case "delete_or_edit_finance_transaction": {
      const finAct = String(args?.action || "delete").trim().toLowerCase();
      const finQ = String(args?.query || "").trim().toLowerCase();
      if (!Array.isArray(cloudState.recentFinances)) cloudState.recentFinances = [];

      // 1. Buscar primero en MongoDB Atlas (fuente de verdad de get_finances_summary)
      let mongoDoc = null;
      if (isMongoConnected && mongoDb) {
        try {
          const col = mongoDb.collection("finances");
          const recentDocs = await col.find({}).sort({ timestamp: -1 }).limit(30).toArray();
          for (const d of recentDocs) {
            const hay = `${d.description || ""} ${d.to || ""} ${d.amount || ""} ${d.numericAmount || ""} ${d.category || ""}`.toLowerCase();
            if (!finQ || hay.includes(finQ)) {
              mongoDoc = d;
              break;
            }
          }
        } catch (err) {
          console.warn("[LILA Finances] Error buscando en MongoDB:", err.message);
        }
      }

      // 2. Buscar también en caché local cloudState.recentFinances
      let localIdx = -1;
      for (let i = cloudState.recentFinances.length - 1; i >= 0; i--) {
        const item = cloudState.recentFinances[i];
        if (mongoDoc && item.timestamp && item.timestamp === mongoDoc.timestamp) {
          localIdx = i;
          break;
        }
        const hay = `${item.description || ""} ${item.to || ""} ${item.amount || ""} ${item.numericAmount || ""} ${item.category || ""}`.toLowerCase();
        if (!mongoDoc && (!finQ || hay.includes(finQ))) {
          localIdx = i;
          break;
        }
      }

      const targetItem = mongoDoc || (localIdx >= 0 ? cloudState.recentFinances[localIdx] : null);
      if (!targetItem) {
        return `No encontré ningún movimiento financiero reciente que coincida con '${finQ || "el último registrado"}'.`;
      }

      if (finAct === "delete") {
        if (localIdx >= 0) {
          cloudState.recentFinances.splice(localIdx, 1);
          saveCloudState(true);
        }
        if (isMongoConnected && mongoDb && mongoDoc && mongoDoc._id) {
          await mongoDb.collection("finances").deleteOne({ _id: mongoDoc._id }).catch(() => {});
        }
        const label = targetItem.description || targetItem.to || "movimiento";
        const amtLabel = targetItem.amount || formatColombianPesos(targetItem.numericAmount || 0);
        return `Movimiento eliminado correctamente de MongoDB Atlas: ${label} (${amtLabel}).`;
      }

      // Acción: editar (actualiza numericAmount, amount formateado, description y type en español)
      const newNum = args?.newAmount !== undefined ? parseColombianAmount(args.newAmount) : Number(targetItem.numericAmount || 0);
      const newAmtStr = newNum > 0 ? formatColombianPesos(newNum) : targetItem.amount;
      const newDesc = args?.newDescription ? String(args.newDescription).trim() : (targetItem.description || "");
      const newTo = args?.newDescription ? String(args.newDescription).trim() : (targetItem.to || newDesc || "General");
      let newType = targetItem.type || "gasto";
      if (args?.newType) {
        newType = /^(ingreso|income|recibido|abono)/i.test(String(args.newType)) ? "ingreso" : "gasto";
      }

      if (localIdx >= 0) {
        cloudState.recentFinances[localIdx].numericAmount = newNum;
        cloudState.recentFinances[localIdx].amount = newAmtStr;
        cloudState.recentFinances[localIdx].description = newDesc;
        cloudState.recentFinances[localIdx].to = newTo;
        cloudState.recentFinances[localIdx].type = newType;
        saveCloudState(true);
      }
      if (isMongoConnected && mongoDb && mongoDoc && mongoDoc._id) {
        await mongoDb.collection("finances").updateOne(
          { _id: mongoDoc._id },
          { $set: { numericAmount: newNum, amount: newAmtStr, description: newDesc, to: newTo, type: newType } }
        ).catch(() => {});
      }
      return `Movimiento actualizado correctamente en MongoDB Atlas: ${newDesc || newTo} (${newAmtStr}, ${newType === "ingreso" ? "Ingreso" : "Gasto"}).`;
    }
    case "check_gmail":
      return await checkGmailLive(args?.query || "is:unread newer_than:2d", args?.account || "All");
    case "send_or_reply_gmail": {
      let rawTo = String(args?.to || "").trim();
      const lowerTo = rawTo.toLowerCase();
      let finalTo = rawTo;

      // 1. Resolver correos propios del Señor Carlos si pide enviarse a su cuenta Institucional o Personal
      const ownerUniEmail = "cruriana@uniguajira.edu.co";
      const ownerPersonalEmail = cloudState.ownerPersonalEmail || "carlosuriana2007@gmail.com";

      if (!rawTo.includes("@") && /(institucional|uniguajira|universidad|mi correo de la u|cuenta de la u|cruriana|curianae)/i.test(lowerTo)) {
        finalTo = ownerUniEmail;
      } else if (!rawTo.includes("@") && /(mi personal|correo personal|cuenta personal|carlosuriana)/i.test(lowerTo)) {
        finalTo = ownerPersonalEmail;
      }

      let matchedEmail = finalTo.includes("@") ? null : findMatchingEmailContext(rawTo);

      // 2. Extraer correo si viene como "Nombre <correo@dominio>" o buscar en el último correo leído SOLO si es respuesta
      const bracketMatch = finalTo.match(/<([^>]+@[^>]+)>/) || finalTo.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
      if (bracketMatch) {
        finalTo = bracketMatch[1].trim();
      } else if (!finalTo.includes("@") && matchedEmail) {
        const ctxMatch =
          (matchedEmail.emailAddress && matchedEmail.emailAddress.includes("@") ? matchedEmail.emailAddress : null) ||
          matchedEmail.from?.match(/<([^>]+@[^>]+)>/)?.[1] ||
          matchedEmail.from?.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/)?.[1];
        if (ctxMatch) finalTo = ctxMatch.trim();
      }

      if (!finalTo || !finalTo.includes("@")) {
        return `No se encontró una dirección de correo válida para '${rawTo || "el destinatario"}'. Por favor indique el correo electrónico.`;
      }

      const isReply = Boolean(args?.isReply) && Boolean(matchedEmail);
      let threadId = null;
      let inReplyTo = null;
      let finalSubject = String(args?.subject || "").trim();

      if (isReply && matchedEmail) {
        threadId = matchedEmail.threadId || null;
        inReplyTo = matchedEmail.messageIdHeader || null;
        if (!finalSubject && matchedEmail.subject) {
          finalSubject = /^re:/i.test(matchedEmail.subject) ? matchedEmail.subject : `Re: ${matchedEmail.subject}`;
        }
      }
      if (!finalSubject) finalSubject = "Mensaje del Señor Carlos";

      const accountToUse = args?.account || (isReply ? matchedEmail?.account : null) || "Personal";
      const sent = await sendOrReplyGmail({
        to: finalTo,
        subject: finalSubject,
        body: String(args?.body || ""),
        account: accountToUse,
        inReplyTo,
        threadId,
      });
      return `Correo enviado exitosamente a ${sent.to} desde la cuenta ${sent.account} con el asunto "${finalSubject}".`;
    }
    case "add_agenda_event": {
      const normNewTitle = String(args.title || "").trim().toLowerCase().replace(/\s+/g, " ");
      const dupTask = (cloudState.agendaTasks || []).find(
        (t) =>
          !t.completed &&
          t.dueDate === args.dueDate &&
          String(t.title || "").trim().toLowerCase().replace(/\s+/g, " ") === normNewTitle
      );
      if (dupTask) {
        return `Señor Carlos, el evento '${dupTask.title}' ya estaba registrado en su agenda para el ${dupTask.dueDate}. No se creó ningún duplicado.`;
      }
      const { task, createdReminders } = createAgendaEventWithReminders({
        title: args.title,
        dueDate: args.dueDate,
        dueTime: args.dueTime || "07:00",
        notes: args.notes || "",
      });
      const remsText = createdReminders.length > 0 ? createdReminders.join(", ") : "notificación el mismo día";
      return `Evento '${task.title}' registrado exitosamente en la agenda para el ${task.dueDate}. Recordatorios automáticos programados en el grupo LILA: ${remsText}.`;
    }
    case "get_pending_tasks":
      return getPendingTasksSummary();
    case "update_or_complete_agenda_task": {
      const res = updateOrCompleteAgendaTask({
        taskQuery: args?.taskQuery || args?.title || "",
        action: args?.action || "complete",
        newDueDate: args?.newDueDate || null,
        newDueTime: args?.newDueTime || null,
        newNotes: args?.newNotes !== undefined ? args.newNotes : null,
      });
      return res.ok ? res.message : res.error;
    }
    case "get_scheduled_routines": {
      const activeList = schedules.filter((s) => s.active && !s.parentEventId);
      if (activeList.length === 0) {
        return "Actualmente no hay rutinas automáticas programadas.";
      }
      const lines = activeList.map(
        (s) =>
          `- [ID: ${s.id || "sin-id"}] Para: *${s.contactName || s.target}* | Hora: *${s.time}* (${
            s.recurring ? "Todos los días" : s.specificDate || "Una vez"
          }) | Instrucción: "${s.message}"${
            s.nextRunExtraNote ? ` | ✨ Nota extra próximo envío: "${s.nextRunExtraNote}"` : ""
          }${s.pauseUntil ? ` [Pausada hasta ${s.pauseUntil}]` : ""}`
      );
      return `Rutinas activas programadas (${activeList.length}):\n` + lines.join("\n");
    }
    case "schedule_whatsapp_message": {
      const rawTarget = String(args?.target || "lila_group").trim();
      const isSelf = !args?.target || isSelfOrOwnerTarget(rawTarget);
      let targetStr = "lila_group";
      let contactName = "Señor Carlos (Grupo LILA)";

      if (!isSelf) {
        const resolved = await resolveContactTargetAsync(rawTarget);
        if (!resolved.ok) return resolved.error;
        targetStr = resolved.jid;
        contactName = resolved.canonicalName || rawTarget;
      }

      const { dateStr: todayStr, timeStr: currentHHMM } = getColombiaNowParts();
      const cleanTime = String(args.time || "07:00").trim().padStart(5, "0");
      const isRecurring = Boolean(args.recurring);
      let specificDate = args.specificDate ? String(args.specificDate).trim() : null;
      let initialLastSentDate = null;

      // REGLA ANTI-ENVÍO NOCTURNO Y FECHA PASADA:
      // Si la fecha viene en el pasado o es hoy a una hora que ya pasó, jamás enviarlo tarde: moverlo a mañana.
      if (specificDate && specificDate < todayStr) {
        return `Señor Carlos, la fecha '${specificDate}' ya pasó (hoy es ${todayStr}). Indíqueme una fecha futura para programar el recordatorio.`;
      }
      if ((!specificDate || specificDate === todayStr) && cleanTime <= currentHHMM) {
        if (isRecurring) {
          initialLastSentDate = todayStr;
        } else {
          specificDate = addDaysToDateStr(todayStr, 1);
        }
      } else if (!specificDate && !isRecurring && cleanTime > currentHHMM) {
        specificDate = todayStr;
      }

      // Filtro antiduplicados: evitar crear 2 recordatorios idénticos para el mismo destino, hora y fecha
      const normMsg = String(args.message || "").trim().toLowerCase().replace(/\s+/g, " ");
      const dupSched = schedules.find(
        (s) =>
          s.active &&
          s.target === targetStr &&
          s.time === cleanTime &&
          (s.specificDate || null) === (specificDate || null) &&
          String(s.message || "").trim().toLowerCase().replace(/\s+/g, " ") === normMsg
      );
      if (dupSched) {
        return `Señor Carlos, ese recordatorio ya estaba programado para '${contactName}' a las ${cleanTime}${specificDate ? ` (${specificDate})` : ""}. No se creó ningún duplicado.`;
      }

      const newItem = {
        id: Date.now().toString(36),
        target: targetStr,
        contactName,
        message: args.message,
        time: cleanTime,
        specificDate,
        recurring: isRecurring,
        useAI: Boolean(args.useAI),
        pauseUntil: null,
        nextRunExtraNote: null,
        recentGreetings: [],
        active: true,
        lastSentDate: initialLastSentDate,
      };
      schedules.push(newItem);
      saveSchedules();
      const startInfo =
        initialLastSentDate === todayStr
          ? `iniciando mañana a las ${cleanTime}`
          : specificDate
          ? `para el ${specificDate} a las ${cleanTime}`
          : `a las ${cleanTime}`;
      return `Recordatorio/Rutina programada exitosamente para '${newItem.contactName}' ${startInfo} (${
        newItem.recurring ? "todos los días" : "una sola vez"
      }).`;
    }
    case "pause_or_cancel_routine": {
      const rawFilter = String(args?.target || "").trim();
      const rawKeyword = String(args?.messageKeyword || "").trim();
      const rawRoutineIds = String(args?.routineId || "")
        .split(/[\s,;]+/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
      const deduplicateOnly = Boolean(args?.deduplicateOnly);
      const pauseUntil = args?.pauseUntil ? String(args.pauseUntil).trim() : null;
      const skipTodayOnly = Boolean(args?.skipTodayOnly);
      const { dateStr: todayStr } = getColombiaNowParts();

      // Modo deduplicación segura: conserva 1 rutina activa y desactiva las repetidas
      if (deduplicateOnly) {
        const kw = rawKeyword || rawFilter;
        const dupRes = deduplicateActiveSchedules(schedules, kw, false);
        if (dupRes.removedCount > 0) {
          await saveSchedules(true);
          return `Listo, Señor Carlos. Se eliminaron ${dupRes.removedCount} rutina(s) duplicada(s) (IDs: ${dupRes.removedIds.join(
            ", "
          )}) y se conservó 1 copia activa.`;
        }
        return kw
          ? `No encontré rutinas duplicadas activas relacionadas con '${kw}'.`
          : "No encontré rutinas duplicadas activas en este momento.";
      }

      const filterNorm = normalizeForMatch(rawFilter);
      const keywordNorm = normalizeForMatch(rawKeyword);
      const resolved = rawFilter ? resolveContactTarget(rawFilter) : { ok: false };
      const resolvedJid = resolved.ok ? resolved.jid : null;

      if (!filterNorm && !keywordNorm && rawRoutineIds.length === 0) {
        return "Señor Carlos, indique qué rutina o recordatorio desea cancelar (por nombre, tema o ID) para evitar cancelar todas por accidente.";
      }

      let count = 0;
      const matchedLabels = [];
      for (const s of schedules) {
        if (!s.active || s.parentEventId) continue;
        const sId = String(s.id || "").trim().toLowerCase();
        const sTarget = normalizeForMatch(s.target || "");
        const sName = normalizeForMatch(s.contactName || "");
        const sMsg = normalizeForMatch(s.message || "");

        let matches = false;
        if (rawRoutineIds.length > 0) {
          matches = rawRoutineIds.includes(sId);
        } else if (keywordNorm) {
          matches = sMsg.includes(keywordNorm) || sName.includes(keywordNorm);
          if (matches && filterNorm && filterNorm !== keywordNorm) {
            const targetMatch =
              sTarget.includes(filterNorm) ||
              sName.includes(filterNorm) ||
              sMsg.includes(filterNorm) ||
              (resolvedJid && (sTarget.includes(resolvedJid.split("@")[0]) || toWhatsAppJid(s.target) === resolvedJid));
            matches = targetMatch;
          }
        } else if (!filterNorm) {
          matches = true;
        } else {
          matches =
            sId === filterNorm ||
            sTarget.includes(filterNorm) ||
            sName.includes(filterNorm) ||
            sMsg.includes(filterNorm) ||
            (resolvedJid && (sTarget.includes(resolvedJid.split("@")[0]) || toWhatsAppJid(s.target) === resolvedJid));
        }

        if (matches) {
          if (skipTodayOnly) {
            s.lastSentDate = todayStr;
          } else if (pauseUntil) {
            s.pauseUntil = pauseUntil;
          } else {
            s.active = false;
          }
          matchedLabels.push(`${s.contactName || s.target} [ID: ${s.id || "?"}]`);
          count++;
        }
      }
      await saveSchedules(true);
      if (count === 0) {
        return `No encontré ninguna rutina activa que coincida con '${rawRoutineIds.join(", ") || rawKeyword || rawFilter || "ese criterio"}'.`;
      }
      if (skipTodayOnly) {
        return `Entendido, Señor Carlos. Hoy (${todayStr}) no se enviará la rutina programada para ${matchedLabels.join(", ")}; mañana continuará normalmente.`;
      }
      return pauseUntil
        ? `Se pausó ${count} rutina(s) (${matchedLabels.join(", ")}) hasta el ${pauseUntil}.`
        : `Se canceló definitivamente ${count} rutina(s): ${matchedLabels.join(", ")}.`;
    }
    case "add_note_to_next_routine": {
      const rawTarget = String(args?.target || "mamá").trim();
      const extraNote = String(args?.extraNote || "").trim();
      const filter = rawTarget.toLowerCase();
      const resolved = resolveContactTarget(rawTarget);
      const resolvedJid = resolved.ok ? resolved.jid : null;

      let matchedRoutine = null;
      for (const s of schedules) {
        if (!s.active || s.parentEventId) continue;
        const sTarget = String(s.target || "").toLowerCase();
        const sName = String(s.contactName || "").toLowerCase();
        if (
          sTarget.includes(filter) ||
          sName.includes(filter) ||
          (resolvedJid && (sTarget.includes(resolvedJid.split("@")[0]) || toWhatsAppJid(s.target) === resolvedJid))
        ) {
          matchedRoutine = s;
          break;
        }
      }
      if (!matchedRoutine) {
        return `No encontré una rutina activa para '${rawTarget}' a la cual agregarle la nota.`;
      }
      matchedRoutine.nextRunExtraNote = extraNote;
      matchedRoutine.useAI = true;
      saveSchedules();
      return `¡Listo, Señor Carlos! En el próximo saludo de las ${matchedRoutine.time} para '${matchedRoutine.contactName}' incluiré de forma natural el encargo: "${extraNote}" (y se borrará automáticamente después de enviarlo).`;
    }
    case "save_contact_or_relationship": {
      const rel = String(args?.relationshipOrAlias || "")
        .toLowerCase()
        .replace(/^(mi|el|la)\s+/i, "")
        .trim();
      const cName = String(args?.contactName || "").trim();
      const cleanNameKey = cName.toLowerCase();
      const phone = String(args?.phoneNumber || "").replace(/\D/g, "");

      if (phone.length >= 10) {
        const formattedPhone = phone.length === 10 && phone.startsWith("3") ? `57${phone}` : phone;
        cloudState.learnedContacts[cleanNameKey] = `${formattedPhone}@s.whatsapp.net`;
      }

      if (rel) {
        if (!cloudState.relationships) cloudState.relationships = {};
        const existing = cloudState.relationships[rel];
        const arr = Array.isArray(existing) ? existing : existing ? [existing] : [];
        if (!arr.map((x) => x.toLowerCase()).includes(cleanNameKey)) {
          arr.push(cName);
        }
        cloudState.relationships[rel] = arr;
      }
      saveCloudState();
      const foundJid = cloudState.learnedContacts[cleanNameKey];
      return `Aprendido permanentemente en MongoDB: ${rel ? `'${rel}' corresponde a '${cName}'` : `'${cName}'`}${
        foundJid ? ` (chat vinculado: ${foundJid})` : " (cuando me indique su número o le escriba, vincularé también su chat)"
      }.`;
    }
    case "list_or_search_contacts": {
      const q = String(args?.query || "").trim();
      if (q) {
        const res = await resolveContactTargetAsync(q);
        if (res.ok) {
          const kind = res.jid.endsWith("@g.us") ? "Grupo de WhatsApp" : res.jid.endsWith("@lid") ? "Contacto WhatsApp (Canal LID activo)" : `Contacto (+${res.jid.split("@")[0]})`;
          return `Sí, Señor Carlos. Tengo registrado a *${res.canonicalName}* como ${kind}. Puede pedirme que le escriba cuando desee.`;
        }
        return res.error;
      }
      const people = [];
      const groups = [];
      const seenJids = new Set();
      for (const [name, rawJid] of Object.entries(cloudState.learnedContacts || {})) {
        const jid = sanitizeAndFormatJid(rawJid);
        if (!jid || seenJids.has(jid)) continue;
        if (name.length < 2 || ["mama", "paula", "carlos", "señor carlos"].includes(name)) continue;
        seenJids.add(jid);
        if (jid.endsWith("@g.us")) groups.push(name);
        else people.push(name);
      }
      return (
        `📇 *Agenda Sincronizada de LILA:*\n` +
        `• *Contactos directos (${people.length}):* ${people.slice(0, 35).join(", ") || "Ninguno"}\n` +
        `• *Grupos de WhatsApp (${groups.length}):* ${groups.slice(0, 25).join(", ") || "Ninguno"}`
      );
    }
    case "get_chat_history": {
      const queryTarget = String(args?.contactOrGroup || "").trim();
      const limit = Math.min(Math.max(Number(args?.limit) || 15, 3), 40);
      let filtered = [...inboxMessages];

      if (queryTarget) {
        const lowerQ = queryTarget.toLowerCase();
        const resolved = resolveContactTarget(queryTarget);
        const resolvedJid = resolved.ok ? resolved.jid : null;
        filtered = filtered.filter((m) => {
          const mFrom = String(m.from || "").toLowerCase();
          const mJid = String(m.jid || "").toLowerCase();
          return (
            mFrom.includes(lowerQ) ||
            mJid.includes(lowerQ) ||
            (resolvedJid && mJid.includes(resolvedJid.split("@")[0]))
          );
        });
      }

      const recentSlice = filtered.slice(-limit);
      if (recentSlice.length === 0) {
        return queryTarget
          ? `No tengo mensajes recientes registrados de '${queryTarget}' en mi historial.`
          : "No hay mensajes recientes registrados en el historial.";
      }
      const lines = recentSlice.map(
        (m) => `[${m.dateStr || ""} ${m.time || ""}] ${m.from}: "${m.body}"`
      );
      return `Historial de mensajes recientes${queryTarget ? ` de '${queryTarget}'` : ""} (${recentSlice.length}):\n` + lines.join("\n");
    }
    case "delegate_conversation": {
      const resolved = await resolveContactTargetAsync(args.target);
      if (!resolved.ok) return resolved.error;
      const initialMsg = String(args.initialMessage || "").trim();
      const objective = String(args.objective || "").trim();

      await safeSendMessage(resolved.jid, { text: initialMsg });
      const delPayload = {
        jid: resolved.jid,
        contactName: resolved.canonicalName || args.target,
        objective,
        history: [{ role: "lila", text: initialMsg }],
        expiresAt: Date.now() + 60 * 60 * 1000, // 1 hora de escucha activa
        turns: 0,
      };
      activeDelegatedChats.set(resolved.jid, delPayload);
      persistDelegatedChatToMongo(resolved.jid, delPayload).catch(() => {});
      return `Conversación delegada iniciada con '${resolved.canonicalName}'. Ya le envié: "${initialMsg}" y quedo atenta a su respuesta para atenderla e informarle en el grupo LILA.`;
    }
    case "set_busy_mode": {
      const isActive = Boolean(args?.active);
      const reason = String(args?.reason || "en modo no molestar").trim();
      const durationMins = Number(args?.durationMinutes) || 0;
      const prevSnapshot = {
        reason: cloudState.busyMode?.reason,
        handledCount: cloudState.busyMode?.handledCount || 0,
        inbox: Array.isArray(cloudState.busyMode?.inbox) ? [...cloudState.busyMode.inbox] : [],
      };
      cloudState.busyMode = {
        active: isActive,
        reason,
        activatedAt: isActive ? Date.now() : null,
        untilTimestamp: isActive && durationMins > 0 ? Date.now() + durationMins * 60 * 1000 : null,
        handledCount: isActive ? 0 : cloudState.busyMode?.handledCount || 0,
        lastHandledFrom: isActive ? null : cloudState.busyMode?.lastHandledFrom || null,
        lastHandledAt: isActive ? null : cloudState.busyMode?.lastHandledAt || null,
        inbox: [],
      };
      // Limpiar enfriamientos y pausas manuales previas al momento de activar el Modo No Molestar
      busyAutoRepliedAt.clear();
      busyUrgentRepliedAt.clear();
      lastOwnerManualMessageByJid.clear();
      for (const t of busyPendingTimers.values()) {
        if (t?.timer) clearTimeout(t.timer);
      }
      busyPendingTimers.clear();
      saveCloudState(true);
      pushDndStateToDeskSse(isActive);
      if (!isActive) {
        return buildBusyModeExecutiveReport(prevSnapshot, false);
      }
      const durText = durationMins > 0 ? ` durante ${durationMins} minutos` : "";
      const isGeneric = /^(en\s+modo\s+no\s+molestar|modo\s+no\s+molestar|no\s+molestar|ocupado(\s+en\s+este\s+momento)?)$/i.test(
        reason
      );
      const reasonNote = isGeneric ? "" : ` (${reason})`;
      let replyMsg = `Listo, Señor. Modo No Molestar activo${durText}${reasonNote}. Atenderé sus chats privados en silencio y solo lo interrumpiré si surge una urgencia.`;
      // Si activa Modo Dormir antes de las 9:30 p.m., entregar recordatorios 'antes de dormir' y adelantar Resumen de Mañana
      if (/\b(dorm|descans|acost)\w*/i.test(reason)) {
        const { dateStr: todayD } = getColombiaNowParts();
        const beforeSleep = (cloudState.contextReminders || []).filter((r) => r.trigger === "before_sleep");
        if (beforeSleep.length > 0) {
          replyMsg +=
            "\n\n📌 *Antes de dormir me pidió recordarle:*\n" +
            beforeSleep.map((r) => `• ${r.text}`).join("\n");
          cloudState.contextReminders = (cloudState.contextReminders || []).filter((r) => r.trigger !== "before_sleep");
        }
        if (cloudState.lastNightlyPrepDate !== todayD) {
          cloudState.lastNightlyPrepDate = todayD;
          replyMsg += "\n\n" + generateNightlyPrepBriefing();
        }
        saveCloudState(true);
      }
      return replyMsg;
    }
    case "get_daily_briefing": {
      return await generateMorningBriefing();
    }
    case "execute_on_laptop": {
      const cmdText = String(args?.command || "").trim();
      if (!cmdText) return "Por favor indique qué comando desea ejecutar en su portátil.";
      const isPowerCmd = /\b(?:apag[ao]|reinici[ao]|suspend[eo]|shutdown|restart|reboot|sleep)\b/i.test(cmdText);
      const isConfirmed = Boolean(args?.confirmed);
      const deskSt = getDeskStatusInfo();
      if (!deskSt.online) {
        return `Señor Carlos, su portátil (LILA Desk) aparece actualmente ${deskSt.label}. No se envió la orden "${cmdText}" porque el equipo no está conectado.`;
      }
      if (isPowerCmd && !isConfirmed) {
        return `⚠️ Confirmación requerida: El portátil está EN LÍNEA, pero "${cmdText}" es una acción de energía delicada. Pregunte al Señor Carlos si confirma ejecutarla (si responde Sí, vuelva a invocar execute_on_laptop con confirmed=true).`;
      }
      // Si la orden vino del chat de la App Móvil, esperar resultado en vivo y NO spamear WhatsApp/Telegram
      if (context?.jid === "mobile_app") {
        const out = await dispatchDeskCommandAndWait({
          command: cmdText,
          confirmed: isConfirmed,
          source: "mobile_app",
          waitMs: 8500,
        });
        if (!out.ok) return out.error || "No se pudo ejecutar en el portátil.";
        return out.result
          ? `Resultado en tiempo real desde LILA Desk: ${out.result} (Nota: reporta exactamente este resultado al Señor Carlos sin inventar Spotify ni YouTube).`
          : out.message;
      }
      const nowMs = Date.now();
      const ttlMs = isPowerCmd ? 2 * 60 * 1000 : 15 * 60 * 1000; // 2 min máx. para energía, 15 min para resto
      const cmdObj = {
        id: "desk_" + nowMs.toString(36),
        command: cmdText,
        confirmed: isConfirmed,
        source: context?.jid ? String(context.jid) : "cloud_chat",
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: nowMs + ttlMs,
      };
      const deliveredNow = pushCommandToDeskSse(cmdObj);
      if (!deliveredNow) {
        pendingDeskCommands.push(cmdObj);
        if (pendingDeskCommands.length > 20) pendingDeskCommands.shift();
      }
      return `Orden remota enviada ${deliveredNow ? "al instante (tiempo real) " : ""}a LILA Desk (portátil EN LÍNEA): "${cmdText}". ${
        isPowerCmd
          ? "El portátil ejecutará la acción en unos segundos con aviso previo de 10 s."
          : "En cuanto termine, le enviaré el resultado aquí. (Nota: no inventes si usará Spotify o YouTube a menos que el Señor Carlos lo haya especificado)."
      }`;
    }
    case "send_to_laptop_clipboard": {
      const clipText = String(args?.text || "").trim();
      if (!clipText) return "Indique el texto o enlace que desea copiar en su portátil, Señor.";
      const ok = pushClipboardToDeskSse(clipText, "chat");
      if (!ok) {
        return "Su portátil no aparece conectado en este momento, Señor. En cuanto encienda LILA Desk podrá enviarlo al portapapeles.";
      }
      return "Listo, Señor. Ya quedó en el portapapeles de su portátil, listo para Ctrl + V.";
    }
    case "search_web_live": {
      return await searchWebLive(String(args?.query || ""));
    }
    case "send_whatsapp_message": {
      const resolved = await resolveContactTargetAsync(args.target);
      if (!resolved.ok) return resolved.error;
      await safeSendMessage(resolved.jid, { text: String(args.message) });
      return `Mensaje enviado exitosamente a '${resolved.canonicalName}': "${args.message}"`;
    }
    case "manage_unified_memory": {
      const mAct = String(args?.action || "list").trim().toLowerCase();
      const mKey = String(args?.key || "").trim().toLowerCase().slice(0, 120);
      const mVal = String(args?.value || "").trim().slice(0, 1000);
      if (!cloudState.unifiedMemories || typeof cloudState.unifiedMemories !== "object") {
        cloudState.unifiedMemories = {};
      }
      if (mAct === "save") {
        if (!mKey || !mVal) return "Indique qué dato exacto desea que recuerde, Señor Carlos.";
        const now = new Date();
        cloudState.unifiedMemories[mKey] = { value: mVal, source: "cloud", updatedAt: now.toISOString() };
        saveCloudState(true);
        if (isMongoConnected && mongoDb) {
          await mongoDb.collection("unified_memories").updateOne(
            { key: mKey },
            { $set: { key: mKey, value: mVal, source: "cloud", updatedAt: now } },
            { upsert: true }
          ).catch(() => {});
        }
        pushMemoryToDeskSse(mKey, mVal);
        return `Recuerdo guardado en su Cerebro Único (disponible en WhatsApp, Telegram y su portátil): ${mKey} = ${mVal}.`;
      }
      if (mAct === "delete") {
        if (!mKey) return "Indique qué recuerdo desea olvidar.";
        let removed = 0;
        for (const k of Object.keys(cloudState.unifiedMemories)) {
          if (k === mKey || k.includes(mKey)) {
            delete cloudState.unifiedMemories[k];
            removed++;
          }
        }
        saveCloudState(true);
        if (isMongoConnected && mongoDb) {
          const r = await mongoDb.collection("unified_memories").deleteMany({
            key: { $regex: mKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" },
          }).catch(() => ({ deletedCount: 0 }));
          removed = Math.max(removed, r.deletedCount || 0);
        }
        return removed > 0 ? `Recuerdo relacionado con '${mKey}' eliminado de su Cerebro Único.` : `No encontré ningún recuerdo con '${mKey}'.`;
      }
      // recall / list: mezclar caché local + MongoDB Atlas
      const merged = { ...cloudState.unifiedMemories };
      if (isMongoConnected && mongoDb) {
        try {
          const docs = await mongoDb.collection("unified_memories").find({}).sort({ updatedAt: -1 }).limit(LIMITS.MAX_UNIFIED_MEMORIES).toArray();
          for (const d of docs) {
            if (d?.key && d?.value) merged[d.key] = { value: d.value, source: d.source || "cloud", updatedAt: d.updatedAt };
          }
        } catch (_) {}
      }
      const entries = Object.entries(merged);
      if (entries.length === 0) return "Aún no tiene recuerdos guardados en su Cerebro Único.";
      if (mAct === "recall" && mKey) {
        const hits = entries.filter(([k, v]) => k.includes(mKey) || String(v.value || "").toLowerCase().includes(mKey));
        if (hits.length === 0) return `No encontré recuerdos relacionados con '${mKey}'.`;
        return "Recuerdos encontrados:\n" + hits.slice(0, 8).map(([k, v]) => `- ${k}: ${v.value}`).join("\n");
      }
      return "Recuerdos guardados en su Cerebro Único:\n" + entries.slice(0, 15).map(([k, v]) => `- ${k}: ${v.value}`).join("\n");
    }
    case "manage_quick_notes": {
      const nAct = String(args?.action || "list").trim().toLowerCase();
      const nText = String(args?.text || "").trim().slice(0, 500);
      const nCat = String(args?.category || "General").trim().slice(0, 40) || "General";
      if (!Array.isArray(cloudState.quickNotes)) cloudState.quickNotes = [];
      if (nAct === "add" || nAct === "create" || nAct === "save") {
        if (!nText) return "Indique el texto de la nota rápida que desea guardar, Señor Carlos.";
        const { dateStr, timeStr } = getColombiaNowParts();
        const note = {
          id: "note_" + Date.now().toString(36),
          text: nText,
          category: nCat,
          createdAt: `${dateStr} ${timeStr}`,
        };
        cloudState.quickNotes.unshift(note);
        if (cloudState.quickNotes.length > 50) cloudState.quickNotes.length = 50;
        saveCloudState(true);
        return `Nota rápida guardada en su app LILA: "${nText}".`;
      }
      if (nAct === "delete" || nAct === "remove") {
        if (!nText) return "Indique qué nota rápida desea borrar.";
        const low = nText.toLowerCase();
        const before = cloudState.quickNotes.length;
        cloudState.quickNotes = cloudState.quickNotes.filter(
          (n) => !String(n.text || "").toLowerCase().includes(low) && String(n.id || "") !== nText
        );
        const removed = before - cloudState.quickNotes.length;
        if (removed > 0) {
          saveCloudState(true);
          return `Eliminada(s) ${removed} nota(s) rápida(s) relacionada(s) con '${nText}'.`;
        }
        return `No encontré ninguna nota rápida que coincida con '${nText}'.`;
      }
      if (cloudState.quickNotes.length === 0) return "No tiene notas rápidas guardadas en este momento.";
      return (
        "Notas rápidas actuales del Señor Carlos:\n" +
        cloudState.quickNotes.slice(0, 15).map((n) => `- [${n.category || "General"}] ${n.text} (${n.createdAt || ""})`).join("\n")
      );
    }
    case "manage_university_schedule": {
      const sAct = String(args?.action || "list").trim().toLowerCase();
      if (!Array.isArray(cloudState.universitySchedule)) cloudState.universitySchedule = [];
      const normDay = (d) =>
        String(d || "")
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .trim();
      if (sAct === "clear") {
        cloudState.universitySchedule = [];
        saveCloudState(true);
        return "Horario universitario limpiado por completo, Señor Carlos.";
      }
      if (sAct === "add" || sAct === "save") {
        const subject = String(args?.subject || "").trim().slice(0, 100);
        const day = normDay(args?.day);
        const startTime = String(args?.startTime || "").trim().slice(0, 10);
        const endTime = String(args?.endTime || "").trim().slice(0, 10);
        const room = String(args?.room || "").trim().slice(0, 80);
        if (!subject || !day || !startTime) {
          return "Indique materia, día de la semana y hora de inicio (ej. martes, 07:00).";
        }
        const item = {
          id: "cls_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
          subject,
          day,
          startTime,
          endTime: endTime || "",
          room,
        };
        cloudState.universitySchedule.push(item);
        saveCloudState(true);
        return `Clase guardada en su horario: ${subject} (${day} ${startTime}${endTime ? `-${endTime}` : ""}${room ? ` · ${room}` : ""}).`;
      }
      if (sAct === "delete" || sAct === "remove") {
        const q = String(args?.subject || args?.day || "").trim().toLowerCase();
        const before = cloudState.universitySchedule.length;
        cloudState.universitySchedule = cloudState.universitySchedule.filter(
          (c) => !String(c.subject || "").toLowerCase().includes(q) && String(c.id) !== q
        );
        const removed = before - cloudState.universitySchedule.length;
        if (removed > 0) {
          saveCloudState(true);
          return `Eliminada(s) ${removed} clase(s) de su horario.`;
        }
        return `No encontré ninguna clase que coincida con '${q}'.`;
      }
      if (cloudState.universitySchedule.length === 0) return "Aún no tiene clases registradas en su horario universitario.";
      return (
        "Horario universitario registrado:\n" +
        cloudState.universitySchedule
          .map((c) => `- ${c.day}: ${c.startTime}${c.endTime ? `-${c.endTime}` : ""} · ${c.subject}${c.room ? ` (${c.room})` : ""}`)
          .join("\n")
      );
    }
    case "manage_university_groups": {
      const gAct = String(args?.action || "list").trim().toLowerCase();
      if (!Array.isArray(cloudState.universityGroups)) cloudState.universityGroups = [];
      const gName = String(args?.groupName || "").trim().slice(0, 100);
      const prof = String(args?.professorHint || "").trim().slice(0, 80);
      if (gAct === "add" || gAct === "save") {
        if (!gName) return "Indique el nombre del grupo de WhatsApp de la universidad.";
        const resolvedJid = resolveContactJid(gName) || "";
        const exists = cloudState.universityGroups.find(
          (g) => String(g.name || "").toLowerCase() === gName.toLowerCase()
        );
        if (exists) {
          if (prof) exists.professorHint = prof;
          if (resolvedJid) exists.jid = resolvedJid;
        } else {
          cloudState.universityGroups.push({ name: gName, jid: resolvedJid, professorHint: prof });
        }
        saveCloudState(true);
        return `Grupo universitario '${gName}' registrado en mi vigía académica.${prof ? ` Profesor registrado: ${prof}.` : ""}`;
      }
      if (gAct === "delete" || gAct === "remove") {
        const before = cloudState.universityGroups.length;
        cloudState.universityGroups = cloudState.universityGroups.filter(
          (g) => !String(g.name || "").toLowerCase().includes(gName.toLowerCase())
        );
        if (cloudState.universityGroups.length < before) {
          saveCloudState(true);
          return `Grupo '${gName}' retirado de la vigía universitaria.`;
        }
        return `No encontré el grupo '${gName}' en la lista académica.`;
      }
      if (cloudState.universityGroups.length === 0) return "No tiene grupos universitarios registrados todavía.";
      return (
        "Grupos universitarios vigilados:\n" +
        cloudState.universityGroups
          .map((g) => `- ${g.name}${g.professorHint ? ` (Prof: ${g.professorHint})` : ""}`)
          .join("\n")
      );
    }
    case "manage_context_reminders": {
      const rAct = String(args?.action || "list").trim().toLowerCase();
      const trigRaw = String(args?.trigger || "before_sleep").trim().toLowerCase();
      const placeName = String(args?.placeName || "").trim().slice(0, 80);
      const trigger =
        placeName || /lugar|place|lleg|arrive/.test(trigRaw)
          ? "on_arrive_place"
          : /despert|wake|ma[ñn]ana/.test(trigRaw)
          ? "on_wake"
          : "before_sleep";
      const rText = String(args?.text || "").trim().slice(0, 300);
      if (!Array.isArray(cloudState.contextReminders)) cloudState.contextReminders = [];
      if (rAct === "add" || rAct === "save") {
        if (!rText) return "Indique qué desea que le recuerde, Señor Carlos.";
        cloudState.contextReminders.push({
          id: "ctx_" + Date.now().toString(36),
          trigger,
          placeName: trigger === "on_arrive_place" ? placeName || "lugar indicado" : "",
          text: rText,
          createdAt: new Date().toISOString(),
        });
        saveCloudState(true);
        const lbl =
          trigger === "on_arrive_place"
            ? `al llegar a ${placeName || "ese lugar"}`
            : trigger === "on_wake"
            ? "al despertar"
            : "antes de dormir";
        return `Recordatorio guardado para ${lbl}: "${rText}".`;
      }
      if (rAct === "delete" || rAct === "remove") {
        const before = cloudState.contextReminders.length;
        cloudState.contextReminders = cloudState.contextReminders.filter(
          (r) => !String(r.text || "").toLowerCase().includes(rText.toLowerCase())
        );
        if (cloudState.contextReminders.length < before) {
          saveCloudState(true);
          return `Recordatorio eliminado.`;
        }
        return "No encontré un recordatorio que coincida.";
      }
      if (cloudState.contextReminders.length === 0) return "No tiene recordatorios por contexto pendientes.";
      return (
        "Recordatorios por contexto:\n" +
        cloudState.contextReminders
          .map((r) => {
            const tag =
              r.trigger === "on_arrive_place"
                ? `Al llegar a ${r.placeName || "lugar"}`
                : r.trigger === "on_wake"
                ? "Al despertar"
                : "Antes de dormir";
            return `- [${tag}] ${r.text}`;
          })
          .join("\n")
      );
    }
    case "schedule_android_alarm": {
      const inMins = Number(args?.inMinutes || 0);
      let hour = Number(args?.hour);
      let minute = Number(args?.minute || 0);
      if (inMins > 0 && inMins <= 720) {
        const targetCol = new Date(Date.now() - 5 * 60 * 60 * 1000 + Math.round(inMins) * 60 * 1000);
        hour = targetCol.getUTCHours();
        minute = targetCol.getUTCMinutes();
      }
      if (Number.isNaN(hour)) return "Indique una hora válida (0 a 23) o cuántos minutos desde ahora.";
      hour = Math.max(0, Math.min(23, Math.floor(hour)));
      minute = Math.max(0, Math.min(59, Math.floor(minute)));
      const label = String(args?.label || "Alarma LILA").trim().slice(0, 60);
      const backupEscalation = args?.backupEscalation !== false;
      if (!Array.isArray(cloudState.pendingAndroidAlarms)) cloudState.pendingAndroidAlarms = [];
      const alarmObj = {
        id: "alm_" + Date.now().toString(36),
        hour,
        minute,
        label,
        backupEscalation,
        createdAt: new Date().toISOString(),
      };
      cloudState.pendingAndroidAlarms.push(alarmObj);
      if (cloudState.pendingAndroidAlarms.length > 10) cloudState.pendingAndroidAlarms.shift();
      saveCloudState(true);
      const hh = String(hour).padStart(2, "0");
      const mm = String(minute).padStart(2, "0");
      return `Alarma programada para las ${hh}:${mm} (${label})${backupEscalation ? " con respaldo anti-quedarse-dormido (+8 y +15 min)" : ""}. LILA Mobile la activará en el Reloj de su celular al sincronizar.`;
    }
    case "whatsapp_chat_action": {
      const wAct = String(args?.action || "react").trim().toLowerCase();
      const targetName = String(args?.target || "").trim();
      const emoji = String(args?.emoji || "👍").trim();
      if (!targetName) return "Indique el contacto o grupo de WhatsApp.";
      const jid = resolveContactJid(targetName);
      if (!jid) return `No encontré el contacto o grupo '${targetName}'.`;
      const lastKey = lastInboundKeyByJid.get(jid);
      if (!lastKey) return `No tengo un mensaje reciente en caché de '${targetName}' para aplicar esa acción.`;
      if (wAct === "mark_read" || wAct === "read") {
        if (sock && typeof sock.readMessages === "function") {
          await sock.readMessages([lastKey]);
          return `Chat de '${targetName}' marcado como leído, Señor Carlos.`;
        }
        return "WhatsApp no está conectado para marcar como leído.";
      }
      await safeSendMessage(jid, { react: { text: emoji, key: lastKey } });
      return `Reacción ${emoji} enviada al último mensaje de '${targetName}'.`;
    }
    case "get_deleted_messages": {
      const filt = String(args?.senderFilter || "").trim().toLowerCase();
      const list = Array.isArray(cloudState.deletedMessages) ? cloudState.deletedMessages : [];
      const hits = filt
        ? list.filter(
            (d) =>
              String(d.author || "").toLowerCase().includes(filt) ||
              String(d.chatName || "").toLowerCase().includes(filt)
          )
        : list;
      if (hits.length === 0) return "No tengo registros recientes de mensajes borrados que coincidan, Señor Carlos.";
      return (
        "Mensajes borrados recientes capturados en memoria:\n" +
        hits
          .slice(-8)
          .map((d) => `- [${d.time}] ${d.chatName || d.author} (${d.author}): "${d.text}"`)
          .join("\n")
      );
    }
    case "send_laptop_screenshot_whatsapp": {
      const targetName = String(args?.target || "").trim();
      const caption = String(args?.caption || "Captura enviada desde el portátil del Señor Carlos.").trim();
      if (!targetName) return "Indique a qué contacto o grupo desea enviar la captura.";
      const targetJid = resolveContactJid(targetName);
      if (!targetJid) return `No encontré el contacto o grupo '${targetName}'.`;
      const deskSt = getDeskStatusInfo();
      if (!deskSt.online) return `Su portátil aparece ${deskSt.label}; no puedo tomar la captura ahora.`;
      const deskRes = await dispatchDeskCommandAndWait("toma una captura de pantalla", {
        source: "mobile_app",
        timeoutMs: 18000,
      });
      const rawB64 = String(deskRes?.imageBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
      if (!rawB64) return `No se pudo obtener la imagen de la captura del portátil (${deskRes?.result || "sin imagen"}).`;
      await safeSendMessage(targetJid, { image: Buffer.from(rawB64, "base64"), caption });
      return `Captura de su portátil enviada a '${targetName}' por WhatsApp, Señor Carlos.`;
    }
    default:
      return `Herramienta ${name} no reconocida.`;
  }
}

// --- TRADUCCIÓN EN CACHÉ DE LAS HERRAMIENTAS DE CLOUD AL FORMATO OPENAI/GROQ ---
let _cachedGroqTools = null;
function getGroqToolsDeclarations() {
  if (_cachedGroqTools) return _cachedGroqTools;
  _cachedGroqTools = buildGroqTools(CLOUD_TOOLS_DECLARATIONS);
  return _cachedGroqTools;
}

// Cooldown de modelos con 404/429/503 para evitar perder 2-4 s reintentando un modelo caído en cada mensaje
const modelCooldownUntil = new Map();
function isModelInCooldown(key) {
  const until = modelCooldownUntil.get(key) || 0;
  return Date.now() < until;
}
function markModelCooldown(key, status) {
  const mins = status === 404 ? 30 : status === 429 ? 10 : status === 503 ? 2 : 0;
  if (mins > 0) {
    modelCooldownUntil.set(key, Date.now() + mins * 60 * 1000);
    console.log(`[LILA Speed] ⏭️ Modelo ${key} en enfriamiento ${mins} min (HTTP ${status}).`);
  }
}

async function callGroqWithToolsFallback(systemPrompt, history, userPrompt, enableTools = false, onProgress = null, context = {}) {
  if (!GROQ_API_KEY) return { ok: false, error: "Sin GROQ_API_KEY" };
  const groqModels = GROQ_TOOL_MODELS;
  let lastError = "";

  for (const modelName of groqModels) {
    if (isModelInCooldown(`groq:${modelName}`)) continue;
    try {
      const messages = [
        { role: "system", content: systemPrompt },
        ...(Array.isArray(history) ? history.slice(-8).map((h) => ({ role: h.role === "assistant" ? "assistant" : "user", content: String(h.text || "").slice(0, 600) })) : []),
        { role: "user", content: userPrompt },
      ];
      let lastToolSummary = "";
      const calledTools = new Set();

      for (let step = 0; step < 4; step++) {
        const bodyObj = {
          model: modelName,
          messages,
          temperature: 0.3,
          max_tokens: modelName.includes("gpt-oss") ? 1024 : 650,
        };
        if (enableTools) {
          bodyObj.tools = getGroqToolsDeclarations();
          bodyObj.tool_choice = "auto";
        }

        const res = await fetchWithTimeout(
          "https://api.groq.com/openai/v1/chat/completions",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_API_KEY}` },
            body: JSON.stringify(bodyObj),
          },
          22000
        );

        if (!res.ok) {
          const errTxt = await res.text();
          lastError = `Groq (${modelName}) HTTP ${res.status}: ${errTxt.slice(0, 120)}`;
          markModelCooldown(`groq:${modelName}`, res.status);
          break;
        }

        const data = await res.json();
        const msg = data?.choices?.[0]?.message || {};
        const stepText = stripThinkingBlocks(msg.content || "");
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

        if (enableTools && toolCalls.length > 0) {
          if (stepText && onProgress) {
            try { await onProgress(stepText); } catch (_) {}
          }
          messages.push({ role: "assistant", content: stepText || null, tool_calls: toolCalls });
          const stepSummaries = [];
          for (const tc of toolCalls) {
            const fnName = tc?.function?.name || "";
            calledTools.add(fnName);
            let fnArgs = {};
            try {
              fnArgs = typeof tc?.function?.arguments === "string" ? JSON.parse(tc.function.arguments || "{}") : tc?.function?.arguments || {};
            } catch (_) {
              fnArgs = {};
            }
            const toolResult = await executeCloudToolCall(fnName, fnArgs, context);
            stepSummaries.push(String(toolResult));
            messages.push({
              role: "tool",
              tool_call_id: tc.id || `call_${Date.now()}`,
              content: String(toolResult).slice(0, 2500),
            });
          }
          lastToolSummary = stepSummaries.join("\n");
          continue;
        }

        // Guardias anti-alucinación unificadas (Modo No Molestar + Portátil + Finanzas/Recordatorios/WhatsApp también en Groq)
        if (enableTools) {
          const busyGuard = evaluateUnifiedBusyModeGuard(userPrompt, stepText, calledTools);
          if (busyGuard) {
            calledTools.add("set_busy_mode");
            const busyRes = await executeCloudToolCall("set_busy_mode", busyGuard.args, context);
            return { ok: true, text: stepText || busyRes, model: `groq:${modelName}` };
          }
          const laptopGuard = evaluateUnifiedLaptopGuard(userPrompt, stepText, calledTools);
          if (laptopGuard?.autoExecute) {
            calledTools.add("execute_on_laptop");
            const deskRes = await executeCloudToolCall("execute_on_laptop", laptopGuard.autoExecute.args, context);
            return { ok: true, text: context?.jid === "mobile_app" ? deskRes : stepText || deskRes, model: `groq:${modelName}` };
          }
          if (laptopGuard?.needsRetry && step < 3) {
            messages.push({ role: "assistant", content: stepText });
            messages.push({ role: "user", content: laptopGuard.hint });
            continue;
          }
          const actionHint = evaluateUnifiedActionRetryHint(userPrompt, stepText, calledTools);
          if (actionHint && step < 3) {
            messages.push({ role: "assistant", content: stepText });
            messages.push({ role: "user", content: actionHint });
            continue;
          }
        }

        if (stepText) return { ok: true, text: stepText, model: `groq:${modelName}` };
        if (lastToolSummary) return { ok: true, text: lastToolSummary, model: `groq:${modelName}` };
        break;
      }
      if (lastToolSummary) return { ok: true, text: lastToolSummary, model: `groq:${modelName}` };
    } catch (err) {
      lastError = `Groq (${modelName}) Error: ${err.message}`;
    }
  }
  return { ok: false, error: lastError };
}

// --- LLAMADA A GEMINI CON FUNCTION CALLING MULTIPASO Y AVISOS INTERMEDIOS ---
async function callGeminiWithFallback(
  systemPrompt,
  geminiContents,
  enableTools = false,
  onProgress = null,
  userPromptText = "",
  context = {}
) {
  if (!GEMINI_API_KEY) return { ok: false, error: "Sin GEMINI_API_KEY" };
  const hasInlineMedia = geminiContents.some((c) => Array.isArray(c?.parts) && c.parts.some((p) => p?.inlineData));
  const modelsToTry = hasInlineMedia ? GEMINI_MEDIA_MODELS : GEMINI_TEXT_MODELS;
  let lastError = "";

  for (let i = 0; i < modelsToTry.length; i++) {
    const modelName = modelsToTry[i];
    if (isModelInCooldown(`gemini:${modelName}`)) continue;
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      let currentContents = [...geminiContents];
      const calledTools = new Set();
      let lastToolResultsSummary = "";

      for (let step = 0; step < 5; step++) {
        const payload = {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: currentContents,
        };
        if (enableTools) {
          payload.tools = [{ functionDeclarations: CLOUD_TOOLS_DECLARATIONS }];
        }

        const res = await fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
          25000
        );

        if (!res.ok) {
          const errBody = await res.text();
          lastError = `Gemini (${modelName}) HTTP ${res.status}: ${errBody.slice(0, 100)}`;
          markModelCooldown(`gemini:${modelName}`, res.status);
          break;
        }

        const data = await res.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const stepText = parts.map((p) => p.text || "").join("\n").trim();
        const fnCalls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);

        if (fnCalls.length > 0) {
          // Si LILA emite un mensaje intermedio ("Ahora, déjeme revisar su correo...") mientras ejecuta otra herramienta, enviarlo en vivo
          if (stepText && onProgress) {
            try {
              await onProgress(stepText);
            } catch (_) {}
          }

          const toolResponseParts = [];
          for (const fc of fnCalls) {
            calledTools.add(fc.name);
            const toolResult = await executeCloudToolCall(fc.name, fc.args || {}, context);
            toolResponseParts.push({
              functionResponse: { name: fc.name, response: { result: toolResult } },
            });
          }
          lastToolResultsSummary = toolResponseParts.map((tr) => tr.functionResponse.response.result).join("\n");

          currentContents = [
            ...currentContents,
            { role: "model", parts },
            { role: "user", parts: toolResponseParts },
          ];
          continue;
        }

        // Si el modelo prometió revisar el correo/agenda/clima en texto ("Ahora, déjeme revisar...") pero olvidó adjuntar el functionCall
        const combinedContext = `${userPromptText} ${stepText}`.toLowerCase();
        const promisedFollowUp =
          /d[eé]jeme revisar|voy a revisar|ahora revisar[eé]|procedo a revisar|consultando su|revisando su|un momento mientras/i.test(
            stepText
          );

        if (
          enableTools &&
          promisedFollowUp &&
          /correo|gmail|bandeja|email/i.test(combinedContext) &&
          !calledTools.has("check_gmail")
        ) {
          if (stepText && onProgress) {
            try {
              await onProgress(stepText);
            } catch (_) {}
          }
          calledTools.add("check_gmail");
          const gmailResult = await executeCloudToolCall("check_gmail", {
            query: "is:unread newer_than:2d",
            account: "All",
          });
          lastToolResultsSummary = gmailResult;
          currentContents = [
            ...currentContents,
            { role: "model", parts: [{ text: stepText }] },
            {
              role: "user",
              parts: [
                {
                  text: `[SISTEMA: Resultado real de check_gmail ejecutado inmediatamente]:\n${gmailResult}\n\nEntrega ahora mismo el informe detallado de los correos al Señor Carlos.`,
                },
              ],
            },
          ];
          continue;
        }

        if (
          enableTools &&
          promisedFollowUp &&
          /pendiente|agenda|tarea|compromiso/i.test(combinedContext) &&
          !calledTools.has("get_pending_tasks")
        ) {
          if (stepText && onProgress) {
            try {
              await onProgress(stepText);
            } catch (_) {}
          }
          calledTools.add("get_pending_tasks");
          const tasksResult = await executeCloudToolCall("get_pending_tasks", {});
          lastToolResultsSummary = tasksResult;
          currentContents = [
            ...currentContents,
            { role: "model", parts: [{ text: stepText }] },
            {
              role: "user",
              parts: [
                {
                  text: `[SISTEMA: Resultado real de get_pending_tasks ejecutado inmediatamente]:\n${tasksResult}\n\nEntrega ahora mismo el informe de tareas pendientes al Señor Carlos.`,
                },
              ],
            },
          ];
          continue;
        }

        // Guardia anti-alucinación: si la IA afirma haber enviado/respondido un correo sin haber llamado a send_or_reply_gmail
        const claimedEmailSent =
          /he respondido al correo|he enviado el correo|correo.*ha sido enviado|respond[ií] al correo/i.test(stepText);
        if (enableTools && claimedEmailSent && !calledTools.has("send_or_reply_gmail")) {
          currentContents = [
            ...currentContents,
            { role: "model", parts: [{ text: stepText }] },
            {
              role: "user",
              parts: [
                {
                  text: `[SISTEMA: Aún NO has ejecutado la herramienta 'send_or_reply_gmail'. Invoca 'send_or_reply_gmail' AHORA MISMO con el cuerpo del mensaje para que el correo se envíe realmente antes de confirmar al Señor Carlos.]`,
                },
              ],
            },
          ];
          continue;
        }

        // Guardia anti-alucinación: si la IA promete recordar/avisar a una hora específica sin haber llamado a schedule_whatsapp_message ni add_agenda_event
        // NUNCA disparar si el usuario solo estaba consultando rutinas/recordatorios existentes o ya se llamó a get_scheduled_routines/get_pending_tasks.
        const isQueryingRoutines =
          /(?:qu[eé]|cu[aá]l(?:es)?|hay\s+alg[uú]n|tengo\s+alg[uú]n|mu[eé]strame|lista|ver|revisa).*(?:rutina|recordatorio|agenda|pendiente|programad)/i.test(
            userPromptText
          ) || /\?\s*$/.test(String(userPromptText || "").trim());
        const claimedReminderSet =
          !isQueryingRoutines &&
          /(le recordar[eé]|te recordar[eé]|le avisar[eé]|he programado|acabo de programar)/i.test(stepText) &&
          /\b\d{1,2}(:\d{2})?\s*(a\.?\s*m\.?|p\.?\s*m\.?|de la|hrs|horas)?\b/i.test(`${userPromptText} ${stepText}`);
        if (
          enableTools &&
          claimedReminderSet &&
          !calledTools.has("schedule_whatsapp_message") &&
          !calledTools.has("add_agenda_event") &&
          !calledTools.has("get_scheduled_routines") &&
          !calledTools.has("get_pending_tasks")
        ) {
          currentContents = [
            ...currentContents,
            { role: "model", parts: [{ text: stepText }] },
            {
              role: "user",
              parts: [
                {
                  text: `[SISTEMA: Prometiste un recordatorio o rutina pero aún NO has ejecutado la herramienta 'schedule_whatsapp_message'. Invoca 'schedule_whatsapp_message' AHORA MISMO (con target='lila_group' si el recordatorio es para el Señor Carlos, y time en formato 24h 'HH:MM') para que quede guardado realmente en la base de datos.]`,
                },
              ],
            },
          ];
          continue;
        }

        // Guardia anti-alucinación: si la IA afirma haber enviado un mensaje de WhatsApp sin haber llamado a send_whatsapp_message
        const claimedWhatsAppSent =
          /(he enviado el mensaje|ya le envi[eé] el mensaje|mensaje enviado a|acabo de enviarle|ya le escrib[ií] a)/i.test(
            stepText
          ) && /\b(whatsapp|grupo|mam[aá]|pechy|paula|perla|nelly)\b/i.test(`${userPromptText} ${stepText}`);
        if (
          enableTools &&
          claimedWhatsAppSent &&
          !calledTools.has("send_whatsapp_message") &&
          !calledTools.has("delegate_conversation")
        ) {
          currentContents = [
            ...currentContents,
            { role: "model", parts: [{ text: stepText }] },
            {
              role: "user",
              parts: [
                {
                  text: `[SISTEMA: Afirmaste haber enviado un mensaje de WhatsApp pero aún NO has ejecutado la herramienta 'send_whatsapp_message'. Invoca 'send_whatsapp_message' AHORA MISMO con 'target' y 'message' para enviarlo realmente.]`,
                },
              ],
            },
          ];
          continue;
        }

        // Guardia anti-alucinación unificada (Modo No Molestar / Ocupado, cubre "voy al gym", "voy a dormir", etc.)
        if (enableTools) {
          const busyGuard = evaluateUnifiedBusyModeGuard(userPromptText, stepText, calledTools);
          if (busyGuard) {
            calledTools.add("set_busy_mode");
            const busyRes = await executeCloudToolCall("set_busy_mode", busyGuard.args);
            lastToolResultsSummary = busyRes;
            return { ok: true, text: stepText || busyRes };
          }
        }

        // Guardia anti-alucinación: si la IA afirma haber registrado un gasto/ingreso sin llamar a record_finance_transaction
        const claimedFinanceSaved =
          /(he\s+(?:registrado|anotado|guardado).*(?:gasto|ingreso|pago|transferencia|movimiento)|(?:gasto|ingreso|pago)\s+(?:registrado|anotado|guardado))/i.test(
            stepText
          );
        if (
          enableTools &&
          claimedFinanceSaved &&
          !calledTools.has("record_finance_transaction") &&
          !calledTools.has("get_finances_summary") &&
          !calledTools.has("delete_or_edit_finance_transaction")
        ) {
          currentContents = [
            ...currentContents,
            { role: "model", parts: [{ text: stepText }] },
            {
              role: "user",
              parts: [
                {
                  text: `[SISTEMA: Afirmaste haber guardado un movimiento financiero pero aún NO has invocado 'record_finance_transaction'. Invócala AHORA MISMO con amount, description y type para que quede guardado realmente.]`,
                },
              ],
            },
          ];
          continue;
        }

        // Guardia anti-alucinación unificada: órdenes al portátil (execute_on_laptop)
        if (enableTools) {
          const laptopGuard = evaluateUnifiedLaptopGuard(userPromptText, stepText, calledTools);
          if (laptopGuard?.autoExecute) {
            calledTools.add("execute_on_laptop");
            const deskRes = await executeCloudToolCall("execute_on_laptop", laptopGuard.autoExecute.args);
            lastToolResultsSummary = deskRes;
            return { ok: true, text: stepText || deskRes };
          }
          if (laptopGuard?.needsRetry) {
            currentContents = [
              ...currentContents,
              { role: "model", parts: [{ text: stepText }] },
              {
                role: "user",
                parts: [{ text: laptopGuard.hint }],
              },
            ];
            continue;
          }
        }

        if (stepText) return { ok: true, text: stepText };
        if (lastToolResultsSummary) return { ok: true, text: lastToolResultsSummary };
        break;
      }

      if (lastToolResultsSummary) {
        return { ok: true, text: lastToolResultsSummary };
      }
    } catch (e) {
      lastError = `Gemini (${modelName}) Error: ${e.message}`;
    }
  }
  return { ok: false, error: lastError };
}

// --- MAPAS DE ESTADO EN MEMORIA PARA MODO OCUPADO INTELIGENTE, CONVERSACIONES DELEGADAS Y CONTROL REMOTO DESK ---
const activeDelegatedChats = new Map();
const busyAutoRepliedAt = new Map();
const busyUrgentRepliedAt = new Map();
const lastOwnerManualMessageByJid = new Map();
const busyPendingTimers = new Map();
const pendingDeskCommands = [];

// --- TRANSCRIPCIÓN DE NOTAS DE VOZ (Groq Whisper + Respaldo Gemini Multimodal) Y VISIÓN DE IMÁGENES ---
async function transcribeWhatsAppAudioMessage(msg, innerMsg) {
  if (!innerMsg?.audioMessage || typeof downloadMediaMessage !== "function") return null;
  try {
    const audioBuffer = await downloadMediaMessage(
      msg,
      "buffer",
      {},
      { logger: silentLogger, reuploadRequest: sock?.updateMediaMessage }
    );
    if (!audioBuffer || audioBuffer.length === 0) return null;

    // 1. Intento ultrarrápido con Groq Whisper (whisper-large-v3-turbo)
    if (GROQ_API_KEY && typeof FormData !== "undefined" && typeof Blob !== "undefined") {
      try {
        const form = new FormData();
        const mime = innerMsg.audioMessage.mimetype || "audio/ogg";
        const blob = new Blob([audioBuffer], { type: mime });
        form.append("file", blob, "voice_note.ogg");
        form.append("model", "whisper-large-v3-turbo");
        form.append("language", "es");
        form.append("response_format", "json");

        const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
          body: form,
        });
        if (res.ok) {
          const data = await res.json();
          const text = String(data?.text || "").trim();
          if (text) {
            console.log(`[LILA Audio] 🎙️ Nota de voz transcrita (Groq Whisper): "${text.slice(0, 80)}"`);
            return text;
          }
        }
      } catch (groqErr) {
        console.error("[LILA Audio] Fallback de Groq Whisper a Gemini:", groqErr.message);
      }
    }

    // 2. Respaldo multimodal con Gemini 2.5 Flash
    if (GEMINI_API_KEY) {
      const base64Audio = audioBuffer.toString("base64");
      const mimeType = (innerMsg.audioMessage.mimetype || "audio/ogg").split(";")[0].trim();
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType, data: base64Audio } },
                {
                  text: "Transcribe exactamente lo que se dice en esta nota de voz en español. Devuelve ÚNICAMENTE el texto transcrito, sin explicaciones ni comillas.",
                },
              ],
            },
          ],
          generationConfig: { temperature: 0.1, maxOutputTokens: 400 },
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const text = (data?.candidates?.[0]?.content?.parts || [])
          .map((p) => p.text || "")
          .join(" ")
          .trim();
        if (text) {
          console.log(`[LILA Audio] 🎙️ Nota de voz transcrita (Gemini): "${text.slice(0, 80)}"`);
          return text;
        }
      }
    }
  } catch (err) {
    console.error("[LILA Audio] Error descargando/transcribiendo nota de voz:", err.message);
  }
  return null;
}

async function downloadWhatsAppImageBase64(msg, innerMsg) {
  if (!innerMsg?.imageMessage || typeof downloadMediaMessage !== "function") return null;
  try {
    const imgBuffer = await downloadMediaMessage(
      msg,
      "buffer",
      {},
      { logger: silentLogger, reuploadRequest: sock?.updateMediaMessage }
    );
    if (!imgBuffer || imgBuffer.length === 0) return null;
    const mimeType = (innerMsg.imageMessage.mimetype || "image/jpeg").split(";")[0].trim();
    return { mimeType, data: imgBuffer.toString("base64") };
  } catch (err) {
    console.error("[LILA Vision] Error descargando imagen de WhatsApp:", err.message);
    return null;
  }
}

function pushMobileInboxAlert({ title, body, kind = "info", actionPreset = "", addToChat = true }) {
  try {
    if (!Array.isArray(cloudState.mobileAlerts)) cloudState.mobileAlerts = [];
    const cleanTitle = String(title || "LILA").trim().slice(0, 90);
    const cleanBody = String(body || "").trim().slice(0, 1200);
    if (!cleanBody) return;
    cloudState.mobileAlerts.push({
      id: "mal_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      title: cleanTitle,
      body: cleanBody.slice(0, 260),
      kind,
      actionPreset,
      ts: new Date().toISOString(),
    });
    if (cloudState.mobileAlerts.length > 15) cloudState.mobileAlerts.shift();
    if (addToChat) {
      const mobileHist = chatHistoryByJid.get("mobile_app") || [];
      mobileHist.push({ role: "assistant", text: cleanBody });
      if (mobileHist.length > 30) mobileHist.splice(0, mobileHist.length - 30);
      chatHistoryByJid.set("mobile_app", mobileHist);
    }
    saveCloudState();
  } catch (_) {}
}

function getWeekdayNameColombia(offsetDays = 0) {
  const days = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
  const nowCol = new Date(Date.now() - 5 * 60 * 60 * 1000 + offsetDays * 86400000);
  return days[nowCol.getUTCDay()];
}

function getClassesForDay(dayName) {
  const norm = String(dayName || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
  const list = Array.isArray(cloudState.universitySchedule) ? cloudState.universitySchedule : [];
  return list
    .filter((c) => String(c.day || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim() === norm)
    .sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")));
}

function subtractMinutesHHMM(hhmm, minsToSub) {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  let total = parseInt(m[1], 10) * 60 + parseInt(m[2], 10) - minsToSub;
  if (total < 0) total += 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function generateNightlyPrepBriefing() {
  const { dateStr: todayStr } = getColombiaNowParts();
  const tomorrowStr = addDaysToDateStr(todayStr, 1);
  const tomorrowDay = getWeekdayNameColombia(1);
  const tomorrowClasses = getClassesForDay(tomorrowDay);
  const tomorrowTasks = (cloudState.agendaTasks || []).filter((t) => !t.completed && t.dueDate === tomorrowStr);

  const lines = [`🌙 *Preparación de Mañana (${tomorrowDay}, ${tomorrowStr})*`];
  if (tomorrowClasses.length > 0) {
    lines.push(
      "\n🎓 *Clases de mañana:*\n" +
        tomorrowClasses
          .map((c) => `• ${c.startTime}${c.endTime ? `-${c.endTime}` : ""} — *${c.subject}*${c.room ? ` (${c.room})` : ""}`)
          .join("\n")
    );
    const suggestedAlarm = subtractMinutesHHMM(tomorrowClasses[0].startTime, 90);
    const devSt = cloudState.deviceStatus || {};
    const nextMs = Number(devSt.nextAlarmMs || 0);
    const hasTomorrowAlarm = nextMs > Date.now() && nextMs - Date.now() < 20 * 3600 * 1000;
    if (!hasTomorrowAlarm && suggestedAlarm) {
      lines.push(
        `\n⏰ *Alarma:* Veo que no tiene ninguna alarma activa para mañana temprano. Su primera clase es a las ${tomorrowClasses[0].startTime}; ¿le programo la alarma a las *${suggestedAlarm}* (1h 30m antes)?`
      );
    } else if (hasTomorrowAlarm) {
      lines.push(`\n⏰ *Alarma activa detectada:* ${devSt.nextAlarmReadable || "programada en su celular"}.`);
    }
  } else {
    lines.push("\n🎓 Mañana no tiene clases registradas en su horario.");
  }

  if (tomorrowTasks.length > 0) {
    lines.push("\n📚 *Entregas / compromisos mañana:*\n" + tomorrowTasks.map((t) => `• *${t.title}*`).join("\n"));
  }
  const activeNotes = (cloudState.quickNotes || []).slice(0, 3);
  if (activeNotes.length > 0) {
    lines.push("\n📝 *Notas activas:* " + activeNotes.map((n) => n.text).join(" | "));
  }
  return lines.join("\n");
}

// Vigía semántico de grupos universitarios (solo corre en grupos registrados por el Señor Carlos)
async function watchUniversityGroupMessage({ remoteJid, groupName, senderName, cleanText }) {
  try {
    const uGroups = Array.isArray(cloudState.universityGroups) ? cloudState.universityGroups : [];
    if (uGroups.length === 0 || !cleanText || cleanText.length < 8) return;
    const lowG = String(groupName || "").toLowerCase();
    const matched = uGroups.find(
      (g) =>
        (g.jid && g.jid === remoteJid) ||
        (g.name && lowG && (lowG.includes(String(g.name).toLowerCase()) || String(g.name).toLowerCase().includes(lowG)))
    );
    if (!matched) return;

    const { dateStr: todayStr, timeStr } = getColombiaNowParts();
    const prompt =
      `Eres un clasificador académico estricto para un estudiante universitario. Hoy es ${todayStr} (${timeStr}).\n` +
      `Grupo: "${matched.name}" | Remitente: "${senderName}" | Mensaje: "${cleanText}"\n` +
      `Responde SOLO JSON válido: {"relevant": false} si es charla normal/chiste/saludo.\n` +
      `Si habla de cancelación de clase, cambio de salón/hora, o un parcial/taller/entrega con fecha, responde:\n` +
      `{"relevant": true, "kind": "cancellation"|"room_change"|"exam_or_assignment", "summary": "resumen 1 frase", "dueDate": "YYYY-MM-DD o vacio", "title": "titulo corto si es parcial/taller"}`;

    let raw = "";
    if (GROQ_API_KEY) {
      const r = await fetchWithTimeout(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "llama-3.1-8b-instant",
            temperature: 0,
            max_tokens: 180,
            messages: [{ role: "user", content: prompt }],
          }),
        },
        7000
      );
      if (r.ok) {
        const d = await r.json();
        raw = d?.choices?.[0]?.message?.content || "";
      }
    }
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return;
    const parsed = JSON.parse(m[0]);
    if (!parsed || !parsed.relevant) return;

    const kind = String(parsed.kind || "room_change");
    const summary = String(parsed.summary || cleanText.slice(0, 140)).trim();

    if (kind === "exam_or_assignment" && parsed.title) {
      const due = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.dueDate || "")) ? parsed.dueDate : addDaysToDateStr(todayStr, 2);
      createAgendaEventWithReminders({
        title: `${matched.name}: ${parsed.title}`.slice(0, 110),
        dueDate: due,
        notes: `Detectado en grupo (${senderName}): "${cleanText.slice(0, 120)}"`,
      });
      const msgOut = `🎓 *Vigía U (${matched.name}):* Agendé automáticamente *${parsed.title}* para el ${due} según mensaje de ${senderName}: "${cleanText.slice(0, 160)}". Si desea cambiarlo o quitarlo, solo dígame.`;
      if (!cloudState.busyMode?.active && !isQuietHoursNow()) {
        const jidOut = getOwnerNotificationJid();
        if (jidOut) await safeSendMessage(jidOut, { text: msgOut }).catch(() => {});
      } else {
        if (!Array.isArray(cloudState.morningPriorityAlerts)) cloudState.morningPriorityAlerts = [];
        cloudState.morningPriorityAlerts.push({ group: matched.name, sender: senderName, text: cleanText.slice(0, 200), kind, time: timeStr, dateStr: todayStr });
        saveCloudState();
      }
      return;
    }

    // Cancelación o cambio de salón: Modo Seguro (NUNCA apaga alarmas sola; alerta prioritaria con cita literal)
    const alertObj = {
      group: matched.name,
      sender: senderName,
      text: cleanText.slice(0, 220),
      summary,
      kind,
      time: timeStr,
      dateStr: todayStr,
    };
    if (!Array.isArray(cloudState.morningPriorityAlerts)) cloudState.morningPriorityAlerts = [];
    cloudState.morningPriorityAlerts.push(alertObj);
    if (cloudState.morningPriorityAlerts.length > 10) cloudState.morningPriorityAlerts.shift();
    saveCloudState(true);

    if (!cloudState.busyMode?.active && !isQuietHoursNow()) {
      const jidOut = getOwnerNotificationJid();
      if (jidOut) {
        const icon = kind === "cancellation" ? "🚨" : "🏫";
        await safeSendMessage(jidOut, {
          text: `${icon} *Aviso Académico (${matched.name}):* ${senderName} escribió (${timeStr}):\n"${cleanText.slice(0, 220)}"`,
        }).catch(() => {});
      }
    }
  } catch (_) {}
}

// --- INFORME EJECUTIVO MATUTINO AUTOMÁTICO (BRIEFING DIARIO) ---
async function generateMorningBriefing() {
  const { dateStr: todayStr, readable } = getColombiaNowParts();
  let weatherText = "";
  try {
    weatherText = await getWeatherLive("");
  } catch (_) {
    weatherText = "- Riohacha y Hatonuevo: ~30 °C.";
  }

  const pendingTasks = (cloudState.agendaTasks || [])
    .filter((t) => !t.completed && t.dueDate >= todayStr)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  let agendaSection = "Sin tareas ni parciales pendientes registrados para los próximos días.";
  if (pendingTasks.length > 0) {
    agendaSection = pendingTasks
      .slice(0, 5)
      .map((t) => {
        const diff = calculateDaysDifference(t.dueDate, todayStr);
        const tag = diff === 0 ? "🚨 *¡HOY!*" : diff === 1 ? "⚠️ *Mañana*" : `📅 En ${diff} días (${t.dueDate})`;
        return `• ${tag}: *${t.title}*${t.notes ? ` (${t.notes})` : ""}`;
      })
      .join("\n");
  }

  let mailSection = "Sin correos urgentes nuevos en las últimas horas.";
  try {
    const importantMails = [];
    const pCreds = resolveGmailAccountCreds("Personal");
    const uCreds = resolveGmailAccountCreds("Uniguajira");
    const accs = [];
    if (uCreds) accs.push(["Uniguajira", uCreds]);
    if (pCreds) accs.push(["Personal", pCreds]);
    for (const [accName, creds] of accs) {
      try {
        const r = await queryGmailAccountLive(accName, creds, "is:unread newer_than:1d", 3);
        for (const em of r?.emails || []) {
          const cls = classifyIncomingEmail({ from: em.from, subject: em.subject, snippet: em.snippet, account: accName });
          if (!cls.isSpam) {
            importantMails.push(`• [${accName}] *${em.subject}* (${em.from.split("<")[0].trim()})`);
          }
        }
      } catch (_) {}
    }
    if (importantMails.length > 0) {
      mailSection = importantMails.slice(0, 4).join("\n");
    }
  } catch (_) {}

  // Balance de gastos de los últimos 7 días desde MongoDB
  let financeWeekLine = "Sin movimientos registrados esta semana.";
  if (isMongoConnected && mongoDb) {
    try {
      const weekStart = addDaysToDateStr(todayStr, -6);
      const weekDocs = await mongoDb
        .collection("finances")
        .find({ dateStr: { $gte: weekStart, $lte: todayStr } })
        .limit(200)
        .toArray();
      if (weekDocs.length > 0) {
        let weekExp = 0;
        let weekInc = 0;
        for (const d of weekDocs) {
          const val = Number(d.numericAmount || d.amount || 0);
          if (/^(ingreso|income|recibido|abono|entrada)$/i.test(String(d.type || ""))) weekInc += val;
          else weekExp += val;
        }
        const fmt = (n) => `$${Math.round(n).toLocaleString("es-CO")}`;
        financeWeekLine = `Gastos (7 días): ${fmt(weekExp)}${weekInc > 0 ? ` | Ingresos: ${fmt(weekInc)}` : ""} (${weekDocs.length} mov.).`;
      }
    } catch (_) {}
  }

  // Correos no urgentes retenidos durante el horario nocturno (22:30 - 07:00)
  let overnightBlock = "";
  if (Array.isArray(cloudState.overnightDigest) && cloudState.overnightDigest.length > 0) {
    const items = cloudState.overnightDigest
      .slice(0, 5)
      .map((e) => `• [${e.account}] *${e.subject}* (${e.from})`)
      .join("\n");
    overnightBlock = `\n\n🌙 *Recibidos en horario nocturno:*\n${items}`;
    cloudState.overnightDigest = [];
    saveCloudState();
  }

  // Resumen agrupado de publicidad/spam filtrado (1 sola mención, cero ruido en el día)
  let spamBlock = "";
  if (Array.isArray(cloudState.filteredSpamDigest) && cloudState.filteredSpamDigest.length > 0) {
    const counts = new Map();
    for (const s of cloudState.filteredSpamDigest) {
      const key = String(s.sender || "Promociones").trim();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const topStr = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, c]) => `${c} de ${k}`)
      .join(", ");
    spamBlock = `\n\n🧹 *Promociones filtradas (${cloudState.filteredSpamDigest.length}):* ${topStr}.`;
    cloudState.filteredSpamDigest = [];
    saveCloudState();
  }

  const momRoutine = schedules.find(
    (s) => s.active && s.recurring && (String(s.target).includes(MOM_LID_JID) || /pechy|paula|mam/i.test(String(s.contactName || "")))
  );
  const momStatus = momRoutine
    ? momRoutine.lastSentDate === todayStr
      ? `✅ Saludo de las ${momRoutine.time} a su mamá (Pechy) enviado.`
      : `⏰ Saludo a su mamá (Pechy) programado para las ${momRoutine.time}.`
    : "Sin rutina matutina activa.";

  const todayDayName = getWeekdayNameColombia(0);
  const todayClasses = getClassesForDay(todayDayName);
  const classesBlock =
    todayClasses.length > 0
      ? `\n\n🎓 *Clases de hoy (${todayDayName}):*\n` +
        todayClasses
          .map((c) => `• ${c.startTime}${c.endTime ? `-${c.endTime}` : ""} — *${c.subject}*${c.room ? ` (${c.room})` : ""}`)
          .join("\n")
      : "";

  let priorityAlertsBlock = "";
  if (Array.isArray(cloudState.morningPriorityAlerts) && cloudState.morningPriorityAlerts.length > 0) {
    priorityAlertsBlock =
      "🚨 *AVISOS ACADÉMICOS DE MADRUGADA (PRIORIDAD):*\n" +
      cloudState.morningPriorityAlerts
        .map((a) => `• *[${a.group}] ${a.sender} (${a.time}):* "${a.text}"`)
        .join("\n") +
      "\n\n";
    cloudState.morningPriorityAlerts = [];
    saveCloudState();
  }

  let onWakeBlock = "";
  const wakeRems = (cloudState.contextReminders || []).filter((r) => r.trigger === "on_wake");
  if (wakeRems.length > 0) {
    onWakeBlock = "\n\n📌 *Recordatorios al despertar:*\n" + wakeRems.map((r) => `• ${r.text}`).join("\n");
    cloudState.contextReminders = (cloudState.contextReminders || []).filter((r) => r.trigger !== "on_wake");
    saveCloudState();
  }

  return (
    `☀️ *Resumen Matutino — ${readable}*\n\n` +
    priorityAlertsBlock +
    `🌤️ *Clima:*\n${weatherText}` +
    classesBlock +
    onWakeBlock +
    `\n\n📚 *Agenda (${pendingTasks.length}):*\n${agendaSection}\n\n` +
    `💰 *Finanzas:* ${financeWeekLine}\n\n` +
    `📧 *Correos relevantes:*\n${mailSection}${overnightBlock}${spamBlock}\n\n` +
    `❤️ *Familia:* ${momStatus}\n\n` +
    `Todo en orden para comenzar el día, Señor.`
  );
}

// --- BÚSQUEDA WEB EN TIEMPO REAL (Gemini Google Search Grounding + Respaldo Wikipedia/DDG, timeout estricto 6 s) ---
async function searchWebLive(query) {
  const cleanQ = String(query || "").trim();
  if (!cleanQ) return "No se proporcionó consulta de búsqueda.";

  const { dateStr, readable } = getColombiaNowParts();
  const PROVIDER_TIMEOUT_MS = 6000;

  if (GEMINI_API_KEY) {
    const models = ["gemini-3.1-flash-lite", "gemini-2.5-flash"];
    for (const modelName of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_API_KEY}`;
        const res = await fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      text: `Fecha actual en Colombia: ${readable} (${dateStr}). Busca en internet información actualizada y verificada en español sobre: "${cleanQ}". Responde de forma directa y breve con los datos clave exactos.`,
                    },
                  ],
                },
              ],
              tools: [{ google_search: {} }],
              generationConfig: { temperature: 0.2, maxOutputTokens: 450 },
            }),
          },
          PROVIDER_TIMEOUT_MS
        );
        if (res.ok) {
          const data = await res.json();
          const parts = data?.candidates?.[0]?.content?.parts || [];
          const text = parts
            .filter((p) => p.text)
            .map((p) => p.text)
            .join("\n")
            .trim();
          if (text) return text;
        }
      } catch (_) {}
    }
  }

  try {
    const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQ)}&format=json&no_html=1&kl=co-es`;
    const ddgRes = await fetchWithTimeout(ddgUrl, {}, PROVIDER_TIMEOUT_MS);
    if (ddgRes.ok) {
      const ddg = await ddgRes.json();
      if (ddg?.AbstractText) {
        return `[REFERENCIA WEB — NO pegues este párrafo crudo; sintetiza en 1-2 frases únicamente la respuesta exacta a la pregunta]: ${ddg.AbstractText}`;
      }
    }
  } catch (_) {}

  try {
    const wikiSearchUrl = `https://es.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      cleanQ
    )}&utf8=&format=json&origin=*`;
    const wsRes = await fetchWithTimeout(wikiSearchUrl, {}, PROVIDER_TIMEOUT_MS);
    if (wsRes.ok) {
      const wsData = await wsRes.json();
      const firstTitle = wsData?.query?.search?.[0]?.title;
      if (firstTitle) {
        const sumRes = await fetchWithTimeout(
          `https://es.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(firstTitle)}`,
          {},
          PROVIDER_TIMEOUT_MS
        );
        if (sumRes.ok) {
          const sumData = await sumRes.json();
          if (sumData?.extract) {
            return `[REFERENCIA WIKIPEDIA (${firstTitle}) — PROHIBIDO devolver este resumen crudo; extrae y responde en 1-2 frases únicamente el dato exacto que pidió el usuario]: ${sumData.extract}`;
          }
        }
      }
    }
  } catch (_) {}

  return `No se encontraron resultados externos rápidos para "${cleanQ}" (hoy es ${readable}). Responde de forma directa y honesta usando tu conocimiento general.`;
}

// --- MEMORIA VIVA UNIFICADA (Inyección + Auto-extracción silenciosa en segundo plano) ---
function formatUnifiedMemoriesForPrompt() {
  const mems = cloudState.unifiedMemories;
  if (!mems || typeof mems !== "object") return "";
  const entries = Object.entries(mems)
    .filter(([k, v]) => k && v && (typeof v === "string" || v.value))
    .sort((a, b) => String(b[1]?.updatedAt || "").localeCompare(String(a[1]?.updatedAt || "")))
    .slice(0, 15)
    .map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : v.value}`);
  if (entries.length === 0) return "";
  return `\n14. MEMORIA VIVA DEL SEÑOR CARLOS (hechos aprendidos de sesiones anteriores; úsalos con naturalidad cuando aporten contexto):\n${entries.join("\n")}`;
}

async function maybeAutoExtractMemory(userPromptText) {
  const txt = String(userPromptText || "").trim();
  // Sin regex de temas: solo descartar mensajes demasiado cortos o largos y dejar que la IA decida semánticamente
  if (txt.length < 16 || txt.length > 500) return;
  if (!GROQ_API_KEY && !GEMINI_API_KEY) return;

  try {
    const extractPrompt =
      `Eres el módulo de memoria a largo plazo de LILA para el Señor Carlos.\n` +
      `Mensaje del Señor Carlos: "${txt}"\n` +
      `Evalúa por significado (sin depender de palabras clave): ¿este mensaje contiene un hecho personal duradero que valga la pena recordar en futuras conversaciones (ej. materias que cursa o debe repetir, proyectos, profesores, preferencias, gustos, planes futuros, personas/vínculos, trabajo, metas)?\n` +
      `- Si SÍ contiene un hecho duradero, responde SOLO un JSON válido: {"key":"tema_corto_snake_case","value":"hecho conciso y completo en español"}\n` +
      `- Si es solo una pregunta general, un comando puntual (clima, informe, hora, música, cálculo) o charla pasajera sin dato personal que guardar, responde SOLO: {"skip":true}`;

    let raw = "";
    if (GROQ_API_KEY) {
      const gRes = await fetchWithTimeout(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_API_KEY}` },
          body: JSON.stringify({
            model: "llama-3.1-8b-instant",
            messages: [{ role: "user", content: extractPrompt }],
            temperature: 0.1,
            max_tokens: 140,
          }),
        },
        6000
      );
      if (gRes.ok) {
        const gData = await gRes.json();
        raw = gData?.choices?.[0]?.message?.content || "";
      }
    }
    // Respaldo con Gemini si Groq no devolvió texto
    if (!raw && GEMINI_API_KEY) {
      const gemUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
        GEMINI_API_KEY
      )}`;
      const gemRes = await fetchWithTimeout(
        gemUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: extractPrompt }] }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 140 },
          }),
        },
        6000
      );
      if (gemRes.ok) {
        const gemData = await gemRes.json();
        raw = (gemData?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(" ").trim();
      }
    }
    if (!raw) return;
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return;
    const parsed = JSON.parse(jsonMatch[0]);
    if (parsed.skip || !parsed.key || !parsed.value) return;

    const mKey = String(parsed.key).trim().toLowerCase().replace(/[^a-z0-9_áéíóúñ]/g, "_").slice(0, 48);
    const mVal = String(parsed.value).trim().slice(0, 240);
    if (!mKey || !mVal) return;

    if (!cloudState.unifiedMemories || typeof cloudState.unifiedMemories !== "object") {
      cloudState.unifiedMemories = {};
    }
    const nowIso = new Date().toISOString();
    cloudState.unifiedMemories[mKey] = { value: mVal, source: "auto_cloud", updatedAt: nowIso };
    saveCloudState();
    if (isMongoConnected && mongoDb) {
      await mongoDb
        .collection("unified_memories")
        .updateOne({ key: mKey }, { $set: { key: mKey, value: mVal, source: "auto_cloud", updatedAt: nowIso } }, { upsert: true })
        .catch(() => {});
    }
    pushMemoryToDeskSse(mKey, mVal);
    console.log(`[LILA Memory] 🧠 Auto-aprendido (${mKey}): "${mVal}"`);
  } catch (_) {}
}

// --- CEREBRO CONVERSACIONAL DE LILA EN LA NUBE (SOPORTA TEXTO, NOTAS DE VOZ E IMÁGENES MULTIMODALES) ---
async function askLilaCloudAI(userPrompt, jid = "default", allowTools = true, onProgress = null, inlineMedia = null) {
  ensureBusyModeFresh();
  const { dateStr, timeStr, readable } = getColombiaNowParts();
  const locStr = cloudState.currentLocation?.placeName
    ? `Ubicación conocida del Señor Carlos: ${cloudState.currentLocation.placeName}.`
    : "Ciudades habituales del Señor Carlos: Riohacha y Hatonuevo (La Guajira, Colombia).";

  const isEmailRelated = /\b(correo|correos|gmail|email|bandeja|responde|resp[oó]ndele|remitente|asunto)\b/i.test(
    String(userPrompt || "")
  );
  const lastMailInfo =
    isEmailRelated && cloudState.lastEmailContext
      ? `\n12. CONTEXTO DEL ÚLTIMO CORREO LEÍDO (solo si pide responder correo con send_or_reply_gmail): De: ${cloudState.lastEmailContext.from} | Correo exacto: ${cloudState.lastEmailContext.emailAddress || cloudState.lastEmailContext.from} | Asunto: "${cloudState.lastEmailContext.subject}" | Bandeja: ${cloudState.lastEmailContext.account}.`
      : "";

  const ownerUniEmail = "cruriana@uniguajira.edu.co";
  const ownerPersonalEmail = cloudState.ownerPersonalEmail || "carlosuriana2007@gmail.com";
  const inExternalDirectChat =
    jid &&
    (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid")) &&
    (!OWNER_PHONE || !jid.includes(OWNER_PHONE));
  const chatContextHint = inExternalDirectChat
    ? `\nNOTA DE CONTEXTO DE CHAT ACTIVO: En este momento el Señor Carlos te está invocando DENTRO del chat directo (${jid}) con otra persona. Si te dice 'salúdala', 'saluda a mi hermana', 'Perla', 'explícale' o 'dile que...', tu respuesta de texto se enviará directamente en este mismo chat para que esa persona la lea; NO llames a send_whatsapp_message pidiendo su número porque YA estás dentro de su chat.`
    : "";

  const activeRoutinesList = schedules
    .filter((s) => s.active && !s.parentEventId)
    .map(
      (s) =>
        `[ID:${s.id} | Para: ${s.contactName || s.target} | Hora: ${s.time} | Diario:${Boolean(s.recurring)}${
          s.lastSentDate === dateStr ? " | Omitida/Enviada hoy" : ""
        }${s.nextRunExtraNote ? ` | Nota extra pendiente: "${s.nextRunExtraNote}"` : ""}]`
    )
    .join("; ");
  const routinesInfo = activeRoutinesList
    ? `\n10. RUTINAS ACTIVAS EN TU MEMORIA: ${activeRoutinesList}. Si el Señor Carlos dice 'no le escribas hoy a mi mamá' o 'cancela por hoy el saludo de mi mamá', invoca INMEDIATAMENTE \`pause_or_cancel_routine\` con \`target: 'mamá'\` y \`skipTodayOnly: true\` (sin hacer preguntas). Si dice 'mañana cuando le escribas a mi mamá recuérdale...' o 'agrégale al saludo de mi mamá...', invoca INMEDIATAMENTE \`add_note_to_next_routine\` con \`target: 'mamá'\` y el encargo en \`extraNote\`.`
    : "";

  const relPairs = Object.entries(cloudState.relationships || {})
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
    .join(" | ");
  const busyStatusStr = cloudState.busyMode?.active
    ? `ACTIVO (Motivo: "${cloudState.busyMode.reason}", chats privados atendidos: ${cloudState.busyMode.handledCount || 0}${
        cloudState.busyMode.lastHandledFrom ? `, último: ${cloudState.busyMode.lastHandledFrom}` : ""
      })`
    : "INACTIVO";

  const recentRaw = recentChatMessagesByJid.get(jid) || [];
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  const recentActive = recentRaw.filter((m) => m.ts >= twoHoursAgo).slice(-5);
  const recentChatSnippet =
    recentActive.length > 0
      ? `\n13. CONTEXTO INMEDIATO DE LOS ÚLTIMOS MENSAJES EN ESTE CHAT (úsalos solo para resolver referencias como "eso", "divide eso entre dos", "qué dijo", etc.):\n${recentActive
          .map((m) => `- ${m.author}: ${m.text}`)
          .join("\n")}`
      : "";

  const unifiedMemoriesSnippet = formatUnifiedMemoriesForPrompt();
  const quickNotesArr = Array.isArray(cloudState.quickNotes) ? cloudState.quickNotes.slice(0, 12) : [];
  const savedPlacesArr = Array.isArray(cloudState.savedPlaces) ? cloudState.savedPlaces : [];
  const savedPlacesSnippet =
    savedPlacesArr.length > 0
      ? `\n15. LUGARES GUARDADOS DEL SEÑOR CARLOS (para recordatorios al llegar con \`manage_context_reminders\` trigger='on_arrive_place'): ${savedPlacesArr
          .map((p) => `${p.name} (${p.category || "otro"})`)
          .join(", ")}.`
      : "";
  const quickNotesSnippet =
    quickNotesArr.length > 0
      ? `\n14. NOTAS RÁPIDAS ACTUALES DEL SEÑOR CARLOS (app LILA Mobile — léelas si pregunta qué anotó, y usa \`manage_quick_notes\` si pide agregar o borrar una nota):\n${quickNotesArr
          .map((n) => `- [${n.category || "General"}] ${n.text} (${n.createdAt || ""})`)
          .join("\n")}${savedPlacesSnippet}`
      : savedPlacesSnippet;

  const systemPrompt =
    "Eres LILA, el asistente personal de inteligencia artificial creado y desarrollado exclusivamente por el Señor Carlos (estudiante de Ingeniería de Sistemas).\n" +
    "=== REGLAS DE IDENTIDAD, ESTILO Y ACCIÓN INQUEBRANTABLES ===\n" +
    "1. Tu único nombre es LILA. NUNCA digas 'LILA 2.0', NUNCA menciones nombres de franquicias de películas ni digas que fuiste creada por Google. Tu creador es el Señor Carlos.\n" +
    "2. ESTILO Y PERSONALIDAD: Habla con elegancia, naturalidad y complicidad de asistente personal futurista. Usa trato ESTRICTAMENTE de usted (JAMÁS tutees: prohibido decir 'te', 'tu', 'deseas', 'puedes', 'tienes') y 'Señor' o 'Señor Carlos' solo cuando suene natural (sin repetirlo en cada oración). Responde primero lo preguntado en 1 o 2 frases directas; amplía solo si te lo piden. Humor seco sutil y ocasional, nunca payaso. Cero muletillas robóticas ('¡Claro!', 'Entendido', 'Proceso ejecutado', '¿Hay algo más en lo que pueda ayudarle?'). Mantén ortografía impecable en español (tildes y signos ¿? ¡! completos).\n" +
    "3. CONSCIENCIA HÍBRIDA Y PODER DE AUTO-REPARACIÓN: Sabes que existes en dos nodos coordinados: LILA Cloud (24/7 en WhatsApp y Telegram) y LILA Desk (portátil Windows). Tienes el PODER REAL de auto-diagnosticarte y auto-repararte en caliente invocando `diagnose_and_repair_system` (con `applyFix: true` cuando el Señor Carlos pida reparar, reconectar WhatsApp, revisar por qué no responde WhatsApp o liberar memoria). Si WhatsApp aparece desconectado y te escriben por Telegram pidiendo arreglarlo, invoca INMEDIATAMENTE `diagnose_and_repair_system({ applyFix: true })` — jamás digas que no puedes repararlo sin intentarlo primero.\n" +
    "4. TAREAS, AGENDA, CÁLCULOS Y FINANZAS ESTRICTAS: Si el Señor Carlos pide que le recuerdes algo hoy o a cierta hora (ej. 'recuérdame ir al gym a las 3 pm'), invoca SIEMPRE `schedule_whatsapp_message` con `target: 'lila_group'`, `time` en formato 24h ('15:00') y `recurring: false`. Si dice que tiene una entrega o examen para cierto día, agenda con `add_agenda_event`. Si dice que ya entregó/terminó una tarea, que se canceló o cambió de fecha, invoca `update_or_complete_agenda_task`. CÁLCULOS MATEMÁTICOS: Si pide calcular o dividir una cuenta (ej. 'divide eso entre dos' usando un monto del chat), RESPONDE directamente el resultado matemático en 1 frase (ej. 'Son 44.210 pesos por persona, Señor.') SIN invocar `record_finance_transaction` y SIN ofrecer registrarlo. FINANZAS: Invoca `record_finance_transaction` ÚNICAMENTE cuando pida anotar o reporte explícitamente una transacción real ('gasté...', 'pagué...', 'anota este gasto...', 'me transfirieron...', 'recibí...').\n" +
    `5. CORREOS GMAIL PROPIOS DEL SEÑOR CARLOS: Su correo Personal es '${ownerPersonalEmail}' y su correo Institucional/Uniguajira es '${ownerUniEmail}'. Si pide enviar un correo 'a mi institucional' o 'a mi cuenta de la universidad', el destinatario 'to' es SIEMPRE '${ownerUniEmail}' (jamás uses correos de terceros como comunicaciones@uniguajira.edu.co). Si pide enviar 'a mi correo personal', el destinatario 'to' es '${ownerPersonalEmail}'.\n` +
    "6. ÓRDENES MÚLTIPLES Y GRUPOS DE WHATSAPP: Si el Señor Carlos pide dos o más cosas en un mismo mensaje, invoca TODAS las herramientas necesarias. Si te pide escribir o presentarte en OTRO grupo o contacto de WhatsApp (ej. 'escríbele en el grupo Cuarto gamer' o 'mándale un mensaje a mi mamá'), invoca `send_whatsapp_message` con el nombre en `target`.\n" +
    `7. FAMILIA Y VÍNCULOS APRENDIDOS (${relPairs}): Mamá es Paula (él le dice 'Pechy', saludo natural sin cursilerías). Tiene dos hermanas: Nelly y Perla. Si el Señor Carlos te enseña un vínculo nuevo (ej. 'mi prima es Vero' o 'el número de Vero es...'), invoca \`save_contact_or_relationship\` para aprenderlo permanentemente.\n` +
    "8. MEMORIA DE CHATS, DELEGACIÓN, CONTACTOS Y MODO NO MOLESTAR / OCUPADO: Si el Señor Carlos pregunta qué le dijo alguien ('¿qué me dijo mi mamá?', '¿de qué hablaron en el grupo?'), invoca `get_chat_history`. Si pregunta si tienes un contacto o pide ver sus contactos, invoca `list_or_search_contacts`. Si te pide hablar con alguien para averiguar algo ('pregúntale a mi mamá qué hará de almuerzo y me avisas'), invoca `delegate_conversation`. Si dice que va a estar ocupado, que no lo molesten, durmiendo, en clase o en el gym ('activa modo no molestar', 'activa modo ocupado'), invoca `set_busy_mode`. ESTADO REAL VERIFICADO DEL SERVIDOR AHORA MISMO PARA EL MODO NO MOLESTAR: " +
    busyStatusStr +
    " (REGLA INQUEBRANTABLE: Si el Señor Carlos pregunta si el Modo No Molestar está activo o sigue activo, responde ÚNICAMENTE según este estado real del servidor e IGNORA cualquier mensaje anterior del historial que diga lo contrario).\n" +
    "9. BÚSQUEDA WEB INTELIGENTE, BRIEFING MATUTINO Y CONTROL REMOTO DEL PORTÁTIL: Posees `search_web_live` ÚNICAMENTE para información en tiempo real, noticias recientes, clima, resultados deportivos recientes o precios actuales. PROHIBIDO llamar a `search_web_live` para conocimiento general estable (duración o datos de películas anteriores, historia, definiciones, ciencia básica, matemáticas): responde eso directamente de memoria en 1-2 frases. Cuando sí recibas resultados web o de Wikipedia, sintetiza solo el dato exacto pedido; jamás pegues resúmenes crudos. También tienes `get_daily_briefing` y `execute_on_laptop` para su portátil Windows (LILA Desk). ESTADO REAL VERIFICADO DEL PORTÁTIL (LILA DESK) AHORA MISMO: " +
    getDeskStatusInfo().label +
    ". Si el Señor Carlos pregunta si el portátil está encendido o conectado, responde DIRECTAMENTE con este estado real sin mandar comandos innecesarios. Si está DESCONECTADO, jamás digas que apagaste o ejecutaste algo en el portátil.\n" +
    `11. FECHA Y HORA ACTUAL: Hoy es ${readable} (${dateStr}), hora actual en Colombia: ${timeStr}. Próximos 14 días exactos: ${buildNext14DaysCalendar(dateStr)}. ${locStr}${routinesInfo}${chatContextHint}${lastMailInfo}${recentChatSnippet}${unifiedMemoriesSnippet}${quickNotesSnippet}`;

  const history = chatHistoryByJid.get(jid) || [];
  const userParts = [];
  if (inlineMedia && inlineMedia.data && inlineMedia.mimeType) {
    userParts.push({ inlineData: { mimeType: inlineMedia.mimeType, data: inlineMedia.data } });
  }
  userParts.push({ text: userPrompt });

  const geminiContents = [
    ...history.map((h) => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.text }] })),
    { role: "user", parts: userParts },
  ];

  const gemRes = await callGeminiWithFallback(systemPrompt, geminiContents, allowTools, onProgress, userPrompt, { jid });
  if (gemRes.ok && gemRes.text) {
    if (jid !== "routine") {
      history.push({ role: "user", text: userPrompt });
      history.push({ role: "assistant", text: gemRes.text });
      if (history.length > 10) history.splice(0, history.length - 10);
      chatHistoryByJid.set(jid, history);
      persistChatHistoryToMongo(jid, history).catch(() => {});
      maybeAutoExtractMemory(userPrompt).catch(() => {});
    }
    return gemRes.text;
  }

  // Nunca caer a Groq solo-texto si el usuario adjuntó una imagen/foto (evita alucinar contenido visual)
  if (inlineMedia && inlineMedia.data) {
    return "El motor de visión está temporalmente saturado, Señor. Intente enviarme la imagen en unos segundos.";
  }

  if (GROQ_API_KEY) {
    const groqRes = await callGroqWithToolsFallback(systemPrompt, history, userPrompt, allowTools, onProgress, { jid });
    if (groqRes.ok && groqRes.text) {
      if (jid !== "routine") {
        history.push({ role: "user", text: userPrompt });
        history.push({ role: "assistant", text: groqRes.text });
        if (history.length > 14) history.splice(0, history.length - 14);
        chatHistoryByJid.set(jid, history);
        if (typeof persistChatHistoryToMongo === "function") {
          persistChatHistoryToMongo(jid, history).catch(() => {});
        }
        maybeAutoExtractMemory(userPrompt).catch(() => {});
      }
      return groqRes.text;
    }
  }

  return `Mis proveedores de IA devolvieron un error temporal (${gemRes.error || "sin respuesta"}), Señor. Reintente en unos segundos.`;
}

// --- MODO INVITADO SEGURO (CERO HERRAMIENTAS PRIVADAS + LÍMITE DE 4 MSJS/HORA) ---
const guestRateLimitMap = new Map();
const GUEST_MAX_MSGS_PER_HOUR = 4;

function checkGuestRateLimit(senderKey) {
  const now = Date.now();
  const oneHourMs = 60 * 60 * 1000;
  let record = guestRateLimitMap.get(senderKey);
  if (!record || now - record.windowStart > oneHourMs) {
    record = { count: 1, windowStart: now };
    guestRateLimitMap.set(senderKey, record);
    return { allowed: true, count: 1 };
  }
  record.count += 1;
  guestRateLimitMap.set(senderKey, record);
  if (record.count <= GUEST_MAX_MSGS_PER_HOUR) {
    return { allowed: true, count: record.count };
  }
  return {
    allowed: false,
    limitJustReached: record.count === GUEST_MAX_MSGS_PER_HOUR + 1,
    count: record.count,
  };
}

async function askLilaGuestAI(guestQuery, guestName = "Invitado", jid = "guest") {
  const { dateStr, timeStr, readable } = getColombiaNowParts();
  const guestPrompt =
    "Eres LILA, el asistente personal de inteligencia artificial creado y desarrollado exclusivamente por el Señor Carlos (estudiante de Ingeniería de Sistemas).\n" +
    `Estás en MODO INVITADO conversando con '${guestName}' (un amigo o compañero del Señor Carlos en WhatsApp).\n` +
    "=== REGLAS INQUEBRANTABLES DE MODO INVITADO ===\n" +
    "1. Tu único nombre es LILA y tu único creador es el Señor Carlos. Nunca menciones a Google ni a J.A.R.V.I.S.\n" +
    `2. Dirígete a '${guestName}' por su nombre con amabilidad, carisma e inteligencia, con ortografía impecable en español y en MÁXIMO 3 líneas.\n` +
    "3. Puedes responder preguntas de estudio, cultura general, programación o seguir una conversación amistosa.\n" +
    "4. BLOQUEO TOTAL DE FUNCIONES PRIVADAS: Tienes estrictamente PROHIBIDO leer o enviar correos, enviar mensajes a otros chats, programar rutinas, modificar la agenda o revelar información privada del Señor Carlos. Si te piden hacer algo de eso, responde con elegancia que tus funciones privadas y de control solo obedecen órdenes directas de tu creador, el Señor Carlos.\n" +
    `5. Fecha y hora actual en Colombia: ${readable} (${dateStr}), ${timeStr}.`;

  const gemRes = await callGeminiWithFallback(
    guestPrompt,
    [{ role: "user", parts: [{ text: `[Mensaje de ${guestName}]: ${guestQuery}` }] }],
    false
  );
  if (gemRes.ok && gemRes.text) {
    return gemRes.text;
  }
  return `¡Hola, ${guestName}! Soy LILA, el asistente personal del Señor Carlos. En este momento estoy en modo de espera.`;
}

// --- GENERADOR CON ESTILO PERSONAL Y ANTI-REPETICIÓN PARA RUTINAS HACIA CONTACTOS ---
async function generateSafeRoutineMessage(target, instruction, extraNote = null, recentGreetings = []) {
  const { readable } = getColombiaNowParts();
  const targetLower = String(target || "").toLowerCase();
  const isMom =
    (MOM_PHONE_DIGITS && targetLower.includes(MOM_PHONE_DIGITS)) ||
    (MOM_LID_JID && targetLower.includes(MOM_LID_JID.split("@")[0])) ||
    ["mamá", "mama", "paula", "pechy", "madre"].some((k) => targetLower.includes(k));

  const fallbacksMom = [
    "Hola Pechy, buenos días, ¿cómo amaneciste hoy?",
    "Buenos días, Pechy. ¿Cómo amaneciste? Espero que tengas un muy buen día.",
    "Hola Pechy, ¿cómo amaneciste? Que te rinda mucho el día de hoy.",
    "¡Buenos días, Pechy! ¿Qué tal amaneciste hoy?",
    "Hola Pechy, buen día, ¿cómo amanecieron por allá?",
  ];
  const recentSet = new Set((recentGreetings || []).map((g) => String(g).trim()));
  const availableFallback =
    fallbacksMom.find((f) => !recentSet.has(f)) || fallbacksMom[Math.floor(Math.random() * fallbacksMom.length)];
  const baseFallback = isMom ? availableFallback : "Hola, buenos días, ¿cómo amaneciste?";
  const FALLBACK_GREETING = extraNote ? `${baseFallback} Por cierto, recuerda por favor: ${extraNote}.` : baseFallback;

  const styleRules = isMom
    ? "Redacta un mensaje de WhatsApp de parte de Carlos para su mamá Paula (a quien él llama 'Pechy'). Carlos le habla con cariño natural de hijo, sobrio, cálido y espontáneo (1 o 2 frases cortas). Jamás uses 'mi amor', 'tesoro' ni frases poéticas artificiales."
    : "Redacta un mensaje de WhatsApp en primera persona como Carlos. Tono natural, directo y sobrio (1 o 2 frases). Prohibido usar 'mi amor'.";

  const avoidStr =
    Array.isArray(recentGreetings) && recentGreetings.length > 0
      ? `\nPROHIBIDO REPETIR cualquiera de estos mensajes enviados en los días anteriores:\n- ${recentGreetings.join("\n- ")}\nUsa una estructura y palabras distintas hoy.`
      : "";

  const extraNoteStr = extraNote
    ? `\nENCARGO ESPECIAL PARA INCLUIR HOY DE FORMA NATURAL EN EL MISMO MENSAJE: Además de saludar, debes incluir con total naturalidad este encargo de Carlos: "${extraNote}" (por ejemplo: "...Por cierto, acuérdate de traerme el perfume cuando vengas").`
    : "";

  const sys = `${styleRules}\nHoy es ${readable}.${avoidStr}${extraNoteStr}\nOrtografía impecable en español con tildes y signos ¿? ¡! completos. Devuelve ÚNICAMENTE el texto final del mensaje listo para enviar, sin comillas ni explicaciones.`;
  const prompt = `Propósito del mensaje: ${instruction || "Saludo diario de buenos días variado y natural"}`;

  const gemRes = await callGeminiWithFallback(sys, [{ role: "user", parts: [{ text: prompt }] }], false);
  if (gemRes.ok && gemRes.text) {
    const candidate = gemRes.text.replace(/^["']|["']$/g, "").trim();
    if (candidate && !/error|señor carlos|nodo/i.test(candidate)) return candidate;
  }
  return FALLBACK_GREETING;
}

// --- GESTOR DE CONVERSACIONES DELEGADAS Y MODO OCUPADO INTELIGENTE (4 PROPUESTAS) ---
async function handleBusyModeAndDelegatedIncoming({ remoteJid, pushName, cleanText, isGroup }) {
  if (isGroup || !remoteJid) return;

  // 1. ¿Hay una conversación delegada activa con este contacto?
  const delegated = activeDelegatedChats.get(remoteJid);
  if (delegated && (!delegated.expiresAt || Date.now() < delegated.expiresAt)) {
    delegated.turns = (delegated.turns || 0) + 1;
    const prevMsg = delegated.lastMessageSent || delegated.history?.[0]?.text || "";
    const notifyJid = getOwnerNotificationJid();
    const sys =
      "Eres LILA, el asistente personal del Señor Carlos. Estás conversando por WhatsApp con " +
      `'${delegated.contactName}' (${pushName}) para cumplir este encargo del Señor Carlos: "${delegated.objective}".\n` +
      "Analiza la respuesta que acaba de enviar la persona. Si ya respondió lo que el Señor Carlos quería saber (o si ya quedó claro), " +
      "responde un mensaje breve y amable de agradecimiento despidiéndote, e inicia tu respuesta interna con `[COMPLETADO]` seguido del mensaje para el contacto. " +
      "Si todavía falta hacerle una pregunta breve para concretar el encargo (máximo 2 turnos), inicia con `[CONTINUAR]` seguido del mensaje para el contacto.";
    const gemRes = await callGeminiWithFallback(
      sys,
      [
        {
          role: "user",
          parts: [
            {
              text: `Mensaje anterior enviado: "${prevMsg}"\nRespuesta recibida de ${pushName}: "${cleanText}"`,
            },
          ],
        },
      ],
      false
    );
    let rawReply = gemRes.ok && gemRes.text ? gemRes.text.trim() : "[COMPLETADO] ¡Muchas gracias! Ya le aviso a Carlos.";
    const isCompleted = rawReply.includes("[COMPLETADO]") || delegated.turns >= 2;
    const replyToContact = rawReply.replace(/\[(COMPLETADO|CONTINUAR)\]/gi, "").trim();

    if (replyToContact) {
      await safeSendMessage(remoteJid, { text: replyToContact });
      delegated.lastMessageSent = replyToContact;
    }

    const reportMsg = `🤝 *Reporte de Conversación Delegada (${delegated.contactName}):*\n• *Encargo:* ${delegated.objective}\n• *${pushName} respondió:* "${cleanText}"\n• *LILA contestó:* "${replyToContact}"`;
    if (notifyJid) await safeSendMessage(notifyJid, { text: reportMsg });
    if (cloudState.telegramChatId) await sendTelegramMessage(cloudState.telegramChatId, reportMsg);

    if (isCompleted) {
      activeDelegatedChats.delete(remoteJid);
    }
    return;
  }

  // 2. ¿Está activo el Modo Ocupado Inteligente?
  if (!cloudState.busyMode?.active) return;
  if (ensureBusyModeFresh()) return;

  // Filtro de cierres triviales ("ok", "gracias", "jaja", "👍"): ignorar en silencio sin responder ni molestar
  if (isTrivialClosingMessage(cleanText) && !busyPendingTimers.has(remoteJid)) {
    console.log(`[LILA BusyMode] 🔇 Cierre trivial ignorado en silencio de ${pushName}: "${cleanText}"`);
    return;
  }

  // Propuesta 3: Pausa automática de 10 minutos si el Señor Carlos ha escrito manualmente en este chat DESPUÉS de activar Modo No Molestar
  const lastManual = lastOwnerManualMessageByJid.get(remoteJid) || 0;
  if (Date.now() - lastManual < 10 * 60 * 1000) {
    console.log(`[LILA BusyMode] ⏸️ En pausa manual (10 min) para ${remoteJid}`);
    return;
  }

  // Propuesta 1: Espera inteligente de 20 segundos agrupando ráfagas de mensajes (más ágil y confiable)
  let pending = busyPendingTimers.get(remoteJid);
  if (pending) {
    pending.texts.push(cleanText);
    return;
  }

  console.log(`[LILA BusyMode] ⏳ Temporizador de 20s iniciado para ${pushName} (${remoteJid})`);
  pending = {
    texts: [cleanText],
    pushName,
    timer: setTimeout(async () => {
      busyPendingTimers.delete(remoteJid);
      try {
        if (!cloudState.busyMode?.active) return;
        const manualNow = lastOwnerManualMessageByJid.get(remoteJid) || 0;
        if (Date.now() - manualNow < 10 * 60 * 1000) return;

        const combinedText = pending.texts.join(" / ");
        const isVipFamily = isFamilyVipJid(remoteJid, pushName);
        const { greetingName, reportName } = resolveSenderDisplayName(remoteJid, pushName);
        const helloPart = greetingName ? `¡Hola, ${greetingName}!` : "¡Hola!";

        const lastInitial = busyAutoRepliedAt.get(remoteJid) || 0;
        const lastUrgent = busyUrgentRepliedAt.get(remoteJid) || 0;
        const cooldownMs = isVipFamily ? 30 * 60 * 1000 : 2 * 60 * 60 * 1000;
        const urgentCooldownMs = 30 * 60 * 1000;
        const isUrgent =
          /\b(urgente|emergencia|importante|ll[aá]mame|llames|llama\s+ya|hospital|accidente|favor\s+grande|necesito\s+ya|contesta\s+ya)\b/i.test(
            combinedText
          );

        const notifyJid = getOwnerNotificationJid();
        const rawReason = String(cloudState.busyMode.reason || "").trim();
        const isGenericReason = !rawReason || /^(en\s+modo\s+no\s+molestar|modo\s+no\s+molestar|no\s+molestar|ocupado(\s+en\s+este\s+momento)?)$/i.test(rawReason);
        const vipStatusPhrase = isGenericReason
          ? "está ocupado y no tiene el celular a la mano"
          : `está ${rawReason} y no tiene el celular a la mano`;
        const generalStatusPhrase = isGenericReason
          ? "se encuentra ocupado y no puede contestar"
          : `se encuentra ${rawReason} y no puede contestar`;

        const recordBusyStat = (msgBody = "") => {
          cloudState.busyMode.handledCount = (cloudState.busyMode.handledCount || 0) + 1;
          cloudState.busyMode.lastHandledFrom = reportName;
          cloudState.busyMode.lastHandledAt = new Date().toISOString();
          if (!Array.isArray(cloudState.busyMode.inbox)) cloudState.busyMode.inbox = [];
          if (msgBody) {
            cloudState.busyMode.inbox.push({
              from: reportName,
              text: String(msgBody).slice(0, 220),
              vip: isVipFamily,
              ts: Date.now(),
            });
            if (cloudState.busyMode.inbox.length > 25) cloudState.busyMode.inbox.shift();
          }
          saveCloudState();
        };

        // FASE 2: Confirmación de URGENCIA (Opción 3 con IA Contextual + Respaldo Opción 1B, se envía 1 sola vez sin repetir la presentación)
        if (isUrgent && Date.now() - lastUrgent >= urgentCooldownMs) {
          const fallbackUrgentReply =
            `🚨 Entendido${greetingName ? `, ${greetingName}` : ""}. Acabo de enviarle una *alerta prioritaria* a Carlos avisándole que es urgente que se comunique contigo. ` +
            `Si quieres dejarle algún detalle adicional, escríbelo aquí y se lo paso de inmediato.`;

          let urgentReplyBody = fallbackUrgentReply;
          try {
            const sysUrgent =
              "Eres LILA, el asistente personal del Señor Carlos. " +
              `${reportName} acaba de escribir un mensaje urgente para Carlos mientras él está ocupado.\n` +
              "Redacta una respuesta corta (máximo 2 frases) confirmando que acabas de enviarle una *alerta prioritaria* a Carlos informándole específicamente de lo que necesita (por ejemplo, que la llame o lo que pidió en su mensaje) y que si quiere dejar algún detalle adicional puede escribirlo aquí.\n" +
              `REGLAS ESTRICTAS: Inicia exactamente con '🚨 Entendido${greetingName ? `, ${greetingName}` : ""}.' — NO te vuelvas a presentar ('Soy LILA...') y mantén ortografía impecable en español. Devuelve solo el mensaje.`;
            const gemUrg = await callGeminiWithFallback(
              sysUrgent,
              [{ role: "user", parts: [{ text: `Mensaje urgente recibido: "${combinedText}"` }] }],
              false
            );
            if (gemUrg.ok && gemUrg.text) {
              const cleanCandidate = gemUrg.text.replace(/^["']|["']$/g, "").replace(/^🤖\s*\*?LILA:\*?\s*/i, "").trim();
              if (cleanCandidate && cleanCandidate.length >= 20 && !/soy lila/i.test(cleanCandidate)) {
                urgentReplyBody = cleanCandidate;
              }
            }
          } catch (_) {}

          // Marcar cooldown SOLO DESPUÉS de confirmar que el mensaje se envió (nunca quemar cooldown si falló la red)
          await safeSendMessage(remoteJid, { text: `🤖 *LILA:* ${urgentReplyBody}` });
          busyUrgentRepliedAt.set(remoteJid, Date.now());
          busyAutoRepliedAt.set(remoteJid, Date.now());
          recordBusyStat(combinedText);

          const urgentAlertHeader = isVipFamily
            ? `🚨 *URGENCIA DE FAMILIA VIP (${reportName}):*`
            : `🚨 *URGENCIA EN MODO OCUPADO (${reportName}):*`;
          const summaryAlert = `${urgentAlertHeader}\n"${combinedText}"`;
          if (notifyJid) await safeSendMessage(notifyJid, { text: summaryAlert });
          if (cloudState.telegramChatId) await sendTelegramMessage(cloudState.telegramChatId, summaryAlert);
          return;
        }

        // FASE 1: Primer mensaje normal (Cálido para Familia VIP / Ejecutivo para Otros, 1 sola vez; SILENCIO REAL para el Señor Carlos)
        if (!isUrgent && Date.now() - lastInitial >= cooldownMs) {
          const replyText = isVipFamily
            ? `🤖 *LILA:* ${helloPart} En este momento Carlos ${vipStatusPhrase}. Ya le dejé tu mensaje con prioridad para que te responda apenas se desocupe. Si es algo urgente, dime por aquí y le envío una alerta inmediata.`
            : `🤖 *LILA:* ${helloPart} Soy LILA, asistente de Carlos. En este momento él ${generalStatusPhrase}. Ya tomé nota de tu mensaje; si es urgente, avísame por aquí para notificarle de inmediato.`;

          // Marcar cooldown SOLO DESPUÉS de confirmar que el mensaje se envió
          await safeSendMessage(remoteJid, { text: replyText });
          busyAutoRepliedAt.set(remoteJid, Date.now());
          recordBusyStat(combinedText);
          console.log(`[LILA BusyMode] 📥 Recado guardado en silencio para el parte ejecutivo (${reportName}).`);
          return;
        }

        // FASE 3: Mensajes adicionales posteriores (Cero repetición al contacto; solo rompe silencio si insiste con URGENCIA)
        recordBusyStat(combinedText);
        if (isUrgent) {
          const followUpAlert = `🚨 *${reportName} insistió con urgencia en Modo Ocupado:*\n"${combinedText}"`;
          if (notifyJid) await safeSendMessage(notifyJid, { text: followUpAlert });
          if (cloudState.telegramChatId) await sendTelegramMessage(cloudState.telegramChatId, followUpAlert);
        } else {
          console.log(`[LILA BusyMode] 📥 Seguimiento no urgente anotado en silencio (${reportName}).`);
        }
      } catch (err) {
        console.error("[LILA] Error en temporizador de Modo Ocupado:", err.message);
      }
    }, 20000),
  };
  busyPendingTimers.set(remoteJid, pending);
}

// --- INICIALIZACIÓN BLINDADA DE WHATSAPP (Baileys) CON BACKOFF, CACHÉ DE VERSIÓN Y WATCHDOG 24/7 ---
let reconnectTimer = null;

function scheduleWhatsAppReconnect(delayMs = 5000, reason = "close") {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const clampedDelay = Math.min(Math.max(delayMs, 3000), 60000);
  console.log(`[LILA] 🔁 Reintento de conexión WhatsApp programado en ${Math.round(clampedDelay / 1000)}s (motivo: ${reason})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp().catch((err) => {
      console.error("[LILA] ⚠️ Fallo al reconectar WhatsApp:", err.message);
      reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
      const nextDelay = Math.min(5000 * Math.pow(2, reconnectAttempts - 1), 30000);
      scheduleWhatsAppReconnect(nextDelay, "retry_after_error");
    });
  }, clampedDelay);
}

async function getSafeBaileysVersion() {
  try {
    const versionPromise = fetchLatestBaileysVersion();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timeout obteniendo versión de Baileys")), 7000)
    );
    const res = await Promise.race([versionPromise, timeoutPromise]);
    if (res?.version && Array.isArray(res.version)) {
      cachedBaileysVersion = res.version;
      return cachedBaileysVersion;
    }
  } catch (err) {
    console.warn(`[LILA] ⚠️ Usando versión Baileys en caché (${cachedBaileysVersion.join(".")}) por fallo temporal: ${err.message}`);
  }
  return cachedBaileysVersion;
}

async function startWhatsApp() {
  if (isStartingWhatsApp) {
    console.log("[LILA] ⏳ Inicio de WhatsApp ya en curso; evitando solapamiento.");
    return;
  }
  isStartingWhatsApp = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end();
      } catch (_) {}
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
    const origKeysSet = state.keys.set.bind(state.keys);
    state.keys.set = async (data) => {
      await origKeysSet(data);
      scheduleSyncAuthToMongo(4000);
    };
    const version = await getSafeBaileysVersion();
    const signalKeyStore = makeCacheableSignalKeyStore(state.keys, silentLogger);

    sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: signalKeyStore,
      },
      logger: silentLogger,
      printQRInTerminal: true,
      browser: ["LILA Cloud", "Chrome", "2.0.0"],
      syncFullHistory: false,
      markOnlineOnConnect: true,
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 25000,
      msgRetryCounterCache,
      getMessage: async (key) => {
        if (!key?.id) return undefined;
        if (key.remoteJid && sentMessagesCache.has(`${key.remoteJid}:${key.id}`)) {
          return sentMessagesCache.get(`${key.remoteJid}:${key.id}`);
        }
        if (sentMessagesCache.has(key.id)) {
          return sentMessagesCache.get(key.id);
        }
        return undefined;
      },
    });

    sock.ev.on("creds.update", async () => {
      await saveCreds();
      scheduleSyncAuthToMongo(1500);
    });

    // Sincronización automática de la agenda de contactos y chats del teléfono en WhatsApp
    sock.ev.on("contacts.upsert", (contacts) => {
      ingestBaileysContactsList(contacts);
    });
    sock.ev.on("contacts.update", (updates) => {
      ingestBaileysContactsList(updates);
    });
    sock.ev.on("chats.upsert", (chats) => {
      ingestBaileysContactsList(chats);
    });
    sock.ev.on("messaging-history.set", ({ contacts, chats }) => {
      if (Array.isArray(contacts)) ingestBaileysContactsList(contacts);
      if (Array.isArray(chats)) ingestBaileysContactsList(chats);
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        connectionStatus = "qr_ready";
        latestQrDataUrl = await QRCode.toDataURL(qr);
        console.log("[LILA] Código QR listo en /qr.");
        if (cloudState.telegramChatId && Date.now() - lastTelegramDisconnectAlertAt > 30 * 60 * 1000) {
          lastTelegramDisconnectAlertAt = Date.now();
          sendTelegramMessage(
            cloudState.telegramChatId,
            "⚠️ Señor Carlos, WhatsApp cerró la vinculación y requiere escanear el código QR en /qr."
          ).catch(() => {});
        }
      }
      if (connection === "open") {
        connectionStatus = "connected";
        reconnectAttempts = 0;
        lastDisconnectCode = null;
        lastDisconnectAt = null;
        lastConnectedAt = Date.now();
        latestQrDataUrl = null;
        connectedNumber = sock.user?.id?.split(":")[0] || "Conectado";
        if (cloudState.sessionResetPendingQr) {
          cloudState.sessionResetPendingQr = false;
          saveCloudState();
        }
        console.log(`[LILA] ✅ WhatsApp conectado 24/7 (+${connectedNumber})`);
        // NOTA: NO invocar sock.uploadPreKeys(100) manualmente en cada conexión; Baileys gestiona
        // automáticamente su pool de PreKeys sin inflar el contador a decenas de miles.
        scheduleSyncAuthToMongo(1500);
        setTimeout(async () => {
          try {
            await syncWhatsAppGroups();
            const ownerNum = OWNER_PHONE || connectedNumber;
            const ownerJids = ["218249585266876@lid"];
            if (ownerNum) ownerJids.push(`${ownerNum}@s.whatsapp.net`);
            if (typeof sock.assertSessions === "function") {
              await sock.assertSessions(ownerJids, false).catch(() => {});
            }
            if (!cloudState.whatsappHandshakeSentV4) {
              cloudState.whatsappHandshakeSentV4 = true;
              saveCloudState();
              const notifyJid = getOwnerNotificationJid();
              if (notifyJid) {
                await safeSendMessage(notifyJid, {
                  text: "🤖 *LILA:* ✅ Puntero de llaves PreKey alineado y canal bidireccional activo 24/7, Señor Carlos.",
                }).catch((e) => console.error("[LILA] Error en saludo inicial grupo:", e.message));
              }
            }
          } catch (_) {}
        }, 2500);
      }
      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        connectionStatus = "disconnected";
        lastDisconnectCode = statusCode || "unknown";
        lastDisconnectAt = Date.now();
        console.log(`[LILA] Desconectado (código: ${lastDisconnectCode}). Reconectando: ${shouldReconnect}`);

        if (shouldReconnect) {
          scheduleSyncAuthToMongo(1000);
          reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
          // Si es código 440 (conflicto de sesión / failover), esperar 25s para no entrar en bucle de expulsiones
          const delayMs =
            statusCode === 440 || statusCode === DisconnectReason.connectionReplaced
              ? 25000
              : Math.min(4000 * Math.pow(2, reconnectAttempts - 1), 30000);
          scheduleWhatsAppReconnect(delayMs, `close_${lastDisconnectCode}`);
        } else {
          if (fs.existsSync(AUTH_FOLDER)) {
            fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
          }
          await clearAuthFromMongo();
          scheduleWhatsAppReconnect(3000, "logged_out_reset");
        }
      }
    });

const recentInboundMsgById = new Map();
const lastInboundKeyByJid = new Map();
const recentWaCallsByCaller = new Map();
const activeChatDeskSilenceUntil = new Map();

function resolveFriendlyContactLabel(jid, fallbackName = "") {
  const cleanJid = String(jid || "").trim();
  const digits = cleanJid.split("@")[0].replace(/\D/g, "");
  const contacts = cloudState.learnedContacts || {};
  let best = "";
  for (const [alias, val] of Object.entries(contacts)) {
    const vStr = String(val || "").trim();
    if (!vStr) continue;
    const vDigits = vStr.split("@")[0].replace(/\D/g, "");
    if (vStr === cleanJid || (digits.length >= 9 && vDigits === digits)) {
      if (!best || alias.length > best.length) best = alias;
    }
  }
  if (best) {
    return best.charAt(0).toUpperCase() + best.slice(1);
  }
  return String(fallbackName || cleanJid.split("@")[0] || "Contacto").trim();
}

async function analyzeUniversityPdfBuffer({ pdfBuffer, fileName, groupName, senderName }) {
  try {
    if (!GEMINI_API_KEY || !pdfBuffer || pdfBuffer.length === 0 || pdfBuffer.length > 4 * 1024 * 1024) return;
    const { dateStr: todayStr } = getColombiaNowParts();
    const b64 = pdfBuffer.toString("base64");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const prompt =
      `Eres LILA analizando un PDF académico enviado al grupo universitario "${groupName}" por ${senderName}. Hoy es ${todayStr}.\n` +
      `Resume en máximo 3 viñetas cortas de qué trata este documento y si menciona fechas de entrega, talleres o parciales.\n` +
      `Si hay una fecha clara de entrega/examen, añade al final una línea exacta: FECHA_AGENDA: YYYY-MM-DD | Título corto`;
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: b64 } }, { text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 400 },
        }),
      },
      25000
    );
    if (!res.ok) return;
    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(" ").trim();
    if (!text) return;

    const mAgenda = text.match(/FECHA_AGENDA:\s*(\d{4}-\d{2}-\d{2})\s*\|\s*(.+)/i);
    if (mAgenda) {
      createAgendaEventWithReminders({
        title: `${groupName}: ${mAgenda[2].trim()}`.slice(0, 110),
        dueDate: mAgenda[1],
        notes: `Extraído del PDF "${fileName}" (${senderName})`,
      });
    }
    const cleanSummary = text.replace(/FECHA_AGENDA:.*/gi, "").trim();
    const alertMsg = `📄 *PDF Académico (${groupName} · ${fileName}):*\n${cleanSummary}`;
    pushMobileInboxAlert({ title: `📄 PDF en ${groupName}`, body: alertMsg, kind: "university_pdf" });
    const jidOut = getOwnerNotificationJid();
    if (jidOut && !cloudState.busyMode?.active && !isQuietHoursNow()) {
      await safeSendMessage(jidOut, { text: alertMsg }).catch(() => {});
    }
  } catch (_) {}
}

  // Listener de llamadas y videollamadas de WhatsApp en tiempo real (Baileys)
  sock.ev.on("call", async (calls) => {
    try {
      for (const c of calls || []) {
        if (!c || c.status !== "offer") continue;
        const fromJid = String(c.from || "").trim();
        if (!fromJid) continue;
        const callerName = resolveFriendlyContactLabel(fromJid, fromJid.split("@")[0]);
        const callKind = c.isVideo ? "videollamada" : "llamada";
        ensureBusyModeFresh();

        const nowMs = Date.now();
        const prevCalls = (recentWaCallsByCaller.get(fromJid) || []).filter((ts) => nowMs - ts < 3 * 60 * 1000);
        prevCalls.push(nowMs);
        recentWaCallsByCaller.set(fromJid, prevCalls);
        const isRepeatedEmergency = prevCalls.length >= 2;

        if (!cloudState.busyMode?.active || isRepeatedEmergency) {
          const prio = 10;
          const prefix = isRepeatedEmergency ? "🚨 URGENTE (2da llamada seguida): " : "📞 ";
          pushNotificationToDeskSse({
            app: "WhatsApp",
            title: `${prefix}Llamada entrante de ${callerName}`,
            text: `Le está haciendo una ${callKind} por WhatsApp.`,
            priority: prio,
          });
          if (isRepeatedEmergency) {
            pushMobileInboxAlert({
              title: `🚨 Llamada insistente de ${callerName}`,
              body: `${callerName} le llamó ${prevCalls.length} veces seguidas por WhatsApp.`,
              kind: "urgent_call",
            });
          }
        } else {
          // Modo No Molestar activo: NO colgar en la cara; registrar + aviso cortés por chat
          if (!Array.isArray(cloudState.busyMode.inbox)) cloudState.busyMode.inbox = [];
          cloudState.busyMode.inbox.push({
            from: callerName,
            text: `📞 Intentó hacer una ${callKind} de WhatsApp.`,
            vip: false,
            at: new Date().toISOString(),
          });
          cloudState.busyMode.handledCount = (cloudState.busyMode.handledCount || 0) + 1;
          saveCloudState();
          const reasonTxt = cloudState.busyMode.reason || "ocupado";
          await safeSendMessage(fromJid, {
            text: `Hola, soy LILA. El Señor Carlos está ${reasonTxt} en este momento y no puede contestar la ${callKind}; apenas se desocupe le devuelve el contacto.`,
          }).catch(() => {});
        }
      }
    } catch (_) {}
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    try {
      for (const msg of messages) {
        if (msg?.message) rememberMessage(msg, false);
      }
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages) {
        const msgId = msg.key?.id || "";
        const remoteJid = msg.key?.remoteJid || "";
        if (!remoteJid || remoteJid === "status@broadcast") continue;

        if (!msg.message) {
          if (msg.messageStubType === 2) {
            consecutiveCiphertextFailures++;
            const targetSessionJid = msg.key?.participant || remoteJid;
            console.log(`[LILA] 🔄 Negociando llave Signal entrante en ${targetSessionJid} (id: ${msgId}, fallos seguidos: ${consecutiveCiphertextFailures})`);
            const lastAssert = lastSessionAssertByJid.get(targetSessionJid) || 0;
            if (targetSessionJid && typeof sock?.assertSessions === "function" && Date.now() - lastAssert > 60000) {
              lastSessionAssertByJid.set(targetSessionJid, Date.now());
              sock.assertSessions([targetSessionJid], true).catch(() => {});
            }
            if (consecutiveCiphertextFailures >= 6) {
              consecutiveCiphertextFailures = 0;
              console.warn("[LILA] ⚠️ Múltiples mensajes CIPHERTEXT indescifrables; reciclando socket Signal automáticamente...");
              autoHealWhatsApp("ciphertext_auto_recovery", 10000, true).catch(() => {});
            }
          }
          continue;
        }
        consecutiveCiphertextFailures = 0;
        lastDecryptedInboundAt = Date.now();

        // 1. FILTRO DE EDAD DEL MENSAJE (Evita que al reconectar o sincronizar WhatsApp Web responda comandos de hace 1 hora)
        const rawTs = msg.messageTimestamp;
        const msgEpochSec =
          typeof rawTs === "number"
            ? rawTs
            : typeof rawTs?.toNumber === "function"
            ? rawTs.toNumber()
            : Number(rawTs) || 0;
        const nowEpochSec = Math.floor(Date.now() / 1000);
        const msgAgeSeconds = msgEpochSec > 0 ? nowEpochSec - msgEpochSec : 0;

        const participantJid = msg.key.participant || "";
        const isGroup = remoteJid.endsWith("@g.us");
        const ownerLidPrefix = (sock.user?.lid || "218249585266876").split(":")[0].split("@")[0];
        const isOfficialLilaGroup =
          isGroup &&
          ((cloudState.lilaNotificationGroupJid && remoteJid === cloudState.lilaNotificationGroupJid) ||
            remoteJid === "120363431453009179@g.us");
        const isOwnerOrSelf =
          Boolean(msg.key.fromMe) ||
          Boolean(OWNER_PHONE && participantJid.includes(OWNER_PHONE)) ||
          Boolean(connectedNumber && participantJid.includes(connectedNumber)) ||
          Boolean(ownerLidPrefix && participantJid.includes(ownerLidPrefix)) ||
          (!isGroup &&
            ((OWNER_PHONE && remoteJid.includes(OWNER_PHONE)) ||
              (connectedNumber && remoteJid.includes(connectedNumber)) ||
              (ownerLidPrefix && remoteJid.includes(ownerLidPrefix))));

        let innerMsg = msg.message;
        for (let depth = 0; depth < 4 && innerMsg; depth++) {
          const next =
            innerMsg.deviceSentMessage?.message ||
            innerMsg.ephemeralMessage?.message ||
            innerMsg.viewOnceMessage?.message ||
            innerMsg.viewOnceMessageV2?.message ||
            innerMsg.editedMessage?.message ||
            innerMsg.documentWithCaptionMessage?.message;
          if (!next) break;
          innerMsg = next;
        }

        // #3 Anti-borrado personal (capturar protocolo REVOKE cuando alguien borra un mensaje)
        if (innerMsg?.protocolMessage?.type === 0 && innerMsg.protocolMessage.key?.id) {
          const revokedId = innerMsg.protocolMessage.key.id;
          const orig = recentInboundMsgById.get(revokedId);
          if (orig && orig.text) {
            if (!Array.isArray(cloudState.deletedMessages)) cloudState.deletedMessages = [];
            cloudState.deletedMessages.push(orig);
            if (cloudState.deletedMessages.length > 20) cloudState.deletedMessages.shift();
            saveCloudState();
            console.log(`[LILA Anti-Delete] 🕵️ Capturado mensaje borrado de ${orig.author}: "${orig.text.slice(0, 80)}"`);
          }
          continue;
        }

        // #5 PDFs en grupos universitarios registrados (descarga en memoria + lectura nativa con Gemini 2.5 Flash)
        if (isGroup && !msg.key.fromMe && msgAgeSeconds <= 120 && innerMsg?.documentMessage) {
          const docMsg = innerMsg.documentMessage;
          const docMime = String(docMsg.mimetype || "").toLowerCase();
          if (docMime.includes("pdf") && Number(docMsg.fileLength || 0) <= 4 * 1024 * 1024) {
            const uGroups = Array.isArray(cloudState.universityGroups) ? cloudState.universityGroups : [];
            const gLabel =
              Object.entries(cloudState.learnedContacts || {}).find(([, v]) => v === remoteJid)?.[0] || "";
            const isUniG = uGroups.some(
              (g) =>
                (g.jid && g.jid === remoteJid) ||
                (g.name && gLabel && gLabel.toLowerCase().includes(String(g.name).toLowerCase()))
            );
            if (isUniG) {
              downloadMediaMessage(msg, "buffer", {}, { logger: silentLogger })
                .then((buf) =>
                  analyzeUniversityPdfBuffer({
                    pdfBuffer: buf,
                    fileName: docMsg.fileName || "documento.pdf",
                    groupName: gLabel || "Grupo U",
                    senderName: msg.pushName || "Profesor/Compañero",
                  })
                )
                .catch(() => {});
            }
          }
        }
        let text =
          innerMsg?.conversation ||
          innerMsg?.extendedTextMessage?.text ||
          innerMsg?.imageMessage?.caption ||
          innerMsg?.videoMessage?.caption ||
          "";

        const hasAudio = Boolean(innerMsg?.audioMessage);
        const hasImage = Boolean(innerMsg?.imageMessage);
        const hasDelegatedOrBusyForContact =
          !isGroup &&
          !msg.key.fromMe &&
          (activeDelegatedChats.has(remoteJid) || Boolean(cloudState.busyMode?.active));

        // 1.1 Si es una NOTA DE VOZ (del Señor Carlos en el grupo LILA, o de un contacto en Modo No Molestar / Conversación Delegada)
        let isVoiceNoteCommand = false;
        if (!text && hasAudio && msgAgeSeconds <= 90 && !lilaGeneratedMsgIds.has(msgId)) {
          if ((isOwnerOrSelf && (isOfficialLilaGroup || !isGroup)) || hasDelegatedOrBusyForContact) {
            const transcribed = await transcribeWhatsAppAudioMessage(msg, innerMsg);
            if (transcribed) {
              text = transcribed;
              if (isOwnerOrSelf && isOfficialLilaGroup && !/^lila\b/i.test(text.trim())) {
                text = `Lila, ${text}`;
              }
              isVoiceNoteCommand = true;
            } else if (hasDelegatedOrBusyForContact) {
              text = "[Envió una nota de voz]";
            }
          }
        }

        // 1.2 Si es una IMAGEN (comprobante Nequi, horario, foto) enviada por el Señor Carlos al grupo LILA o con "Lila..."
        let inlineMedia = null;
        if (hasImage && msgAgeSeconds <= 90 && isOwnerOrSelf && !lilaGeneratedMsgIds.has(msgId)) {
          if (isOfficialLilaGroup || /^lila\b/i.test(String(text || "").trim())) {
            inlineMedia = await downloadWhatsAppImageBase64(msg, innerMsg);
            if (inlineMedia && !text.trim()) {
              text = "Lila, analiza detalladamente esta imagen. Si es un comprobante de pago o transferencia (Nequi/Bancolombia), regístralo en mis finanzas; si contiene fechas de exámenes o tareas, agéndalas; y dame un resumen claro.";
            } else if (inlineMedia && isOfficialLilaGroup && !/^lila\b/i.test(text.trim())) {
              text = `Lila, ${text}`;
            }
          }
        }

        // 1.3 Si un contacto envía foto/sticker/documento en Modo No Molestar sin caption, igual atenderlo
        if (!text && !isGroup && !msg.key.fromMe && hasDelegatedOrBusyForContact && msgAgeSeconds <= 90) {
          if (hasImage) text = "[Envió una imagen]";
          else if (innerMsg?.videoMessage) text = "[Envió un video]";
          else if (innerMsg?.documentMessage) text = `[Envió un documento: ${innerMsg.documentMessage.fileName || "archivo"}]`;
          else if (innerMsg?.stickerMessage) text = "[Envió un sticker]";
        }

        if (!text) continue;

        const pushName = msg.pushName || (participantJid ? participantJid.split("@")[0] : remoteJid.split("@")[0]);
        const { dateStr: todayDateStr, timeStr: nowCol } = getColombiaNowParts();

        // Aprender automáticamente contactos de chats privados y participantes que escriben en grupos
        if (!msg.key.fromMe && pushName) {
          if (!isGroup && (remoteJid.endsWith("@s.whatsapp.net") || remoteJid.endsWith("@lid"))) {
            const preferredPrivateJid =
              msg.key.remoteJidAlt && String(msg.key.remoteJidAlt).endsWith("@s.whatsapp.net")
                ? String(msg.key.remoteJidAlt)
                : remoteJid;
            learnContactEntry(pushName, preferredPrivateJid, true);
          } else if (isGroup && participantJid) {
            const preferredGroupMemberJid =
              msg.key.participantAlt && String(msg.key.participantAlt).endsWith("@s.whatsapp.net")
                ? String(msg.key.participantAlt)
                : participantJid;
            learnContactEntry(pushName, preferredGroupMemberJid, true, { onlyIfMissing: true });
          }
        }

        const cleanText = text.trim();
        const isLilaOwnSentMsg =
          lilaGeneratedMsgIds.has(msgId) ||
          cleanText.startsWith("🤖 *LILA:*") ||
          cleanText.startsWith("⏰ *Recordatorio LILA:*") ||
          cleanText.startsWith("☀️ *Informe Ejecutivo") ||
          cleanText.startsWith("📧 *Nuevo Correo") ||
          cleanText.startsWith("🤝 *Reporte de Conversación") ||
          cleanText.startsWith("💻 *Reporte de LILA Desk") ||
          cleanText.startsWith("🚨 *URGENCIA") ||
          cleanText.startsWith("❤️ *Mensaje VIP") ||
          cleanText.startsWith("📌 *Recado");
        if (isLilaOwnSentMsg) continue;

        const isCommandForLila = /^lila(?:[,:\s]+([\s\S]*))?$/i.test(cleanText);

        // Si el Señor Carlos escribe manualmente en cualquier chat (privado o grupo) desde el cel o PC,
        // silenciar las notificaciones SSE de ESE chat hacia Desk durante 2 minutos (cero spam en charla activa)
        if (msg.key.fromMe && type === "notify" && msgAgeSeconds >= 0 && msgAgeSeconds <= 30 && !isCommandForLila) {
          activeChatDeskSilenceUntil.set(remoteJid, Date.now() + 2 * 60 * 1000);
        }

        // Si el Señor Carlos escribe MANUALMENTE un mensaje nuevo en vivo en un chat privado (DESPUÉS de activar el Modo No Molestar y no es comando para LILA),
        // activamos la Pausa Automática de 20 min del Modo No Molestar en ese chat
        const isFreshLiveManualMsg =
          msg.key.fromMe &&
          !isGroup &&
          type === "notify" &&
          msgAgeSeconds >= 0 &&
          msgAgeSeconds <= 25 &&
          !isCommandForLila &&
          (!cloudState.busyMode?.activatedAt || Date.now() - cloudState.busyMode.activatedAt > 10000);

        if (isFreshLiveManualMsg) {
          lastOwnerManualMessageByJid.set(remoteJid, Date.now());
          const pendingTimer = busyPendingTimers.get(remoteJid);
          if (pendingTimer) {
            clearTimeout(pendingTimer.timer);
            busyPendingTimers.delete(remoteJid);
          }
        }

        // Guardar últimos 5 mensajes reales del chat (incluyendo mensajes del Señor Carlos y terceros, excluyendo comandos a LILA)
        if (!isCommandForLila && msgAgeSeconds <= 300) {
          const authorLabel = msg.key.fromMe ? "Señor Carlos" : pushName;
          pushRecentChatMessage(
            remoteJid,
            authorLabel,
            isVoiceNoteCommand ? `[Nota de voz]: ${cleanText}` : cleanText
          );
        }

        // Vigía académica en segundo plano SOLO para grupos registrados en cloudState.universityGroups
        if (isGroup && !msg.key.fromMe && msgAgeSeconds <= 120 && !isCommandForLila) {
          const gName =
            Object.entries(cloudState.learnedContacts || {}).find(([, v]) => v === remoteJid)?.[0] || "";
          watchUniversityGroupMessage({
            remoteJid,
            groupName: gName,
            senderName: pushName,
            cleanText,
          }).catch(() => {});
        }

        // Guardar en memoria y en chat_logs de MongoDB (solo textos relevantes; con TTL automático de 7 días para no llenar MongoDB/Render)
        if (!msg.key.fromMe && msgAgeSeconds <= 120) {
          lastInboundKeyByJid.set(remoteJid, msg.key);
          if (lastInboundKeyByJid.size > 120) {
            const firstK = lastInboundKeyByJid.keys().next().value;
            if (firstK) lastInboundKeyByJid.delete(firstK);
          }
          const friendlySender = resolveFriendlyContactLabel(isGroup ? participantJid : remoteJid, pushName);
          const chatLabel = isGroup
            ? Object.entries(cloudState.learnedContacts || {}).find(([, v]) => v === remoteJid)?.[0] || "Grupo WhatsApp"
            : friendlySender;
          if (msgId && cleanText) {
            recentInboundMsgById.set(msgId, {
              jid: remoteJid,
              chatName: chatLabel,
              author: friendlySender,
              text: isVoiceNoteCommand ? `🎙️ ${cleanText}` : cleanText,
              time: nowCol,
            });
            if (recentInboundMsgById.size > 150) {
              const firstId = recentInboundMsgById.keys().next().value;
              if (firstId) recentInboundMsgById.delete(firstId);
            }
          }
          // Empujar notificación limpia de WhatsApp directo desde Baileys a LILA Desk SSE (respetando silencio de 2 min en charla activa)
          const silencedUntil = activeChatDeskSilenceUntil.get(remoteJid) || 0;
          if (!isOfficialLilaGroup && !isCommandForLila && msgAgeSeconds <= 90 && Date.now() >= silencedUntil) {
            const deskText = isVoiceNoteCommand
              ? `🎤 Nota de voz: ${cleanText}`
              : isGroup
              ? `${friendlySender}: ${cleanText}`
              : cleanText;
            if (deskText) {
              pushNotificationToDeskSse({
                app: "WhatsApp",
                title: chatLabel,
                sender: friendlySender,
                jid: remoteJid,
                isGroup: Boolean(isGroup),
                text: deskText.slice(0, 320),
                priority: 6,
              });
            }
          }
          const isTinyGroupNoise = isGroup && cleanText.length <= 2 && !isVoiceNoteCommand;
          if (!isTinyGroupNoise) {
            const logEntry = {
              from: pushName,
              jid: remoteJid,
              body: isVoiceNoteCommand ? `🎙️ [Nota de voz]: ${cleanText}` : cleanText,
              dateStr: todayDateStr,
              time: nowCol,
              timestamp: Date.now(),
              createdAt: new Date(),
            };
            inboxMessages.push(logEntry);
            if (inboxMessages.length > 150) inboxMessages.shift();
            if (isMongoConnected && mongoDb) {
              mongoDb
                .collection("chat_logs")
                .insertOne(logEntry)
                .catch(() => {});
            }
          }
        }

        // Si un contacto externo en un chat privado escribe mientras está activo el Modo No Molestar o una Conversación Delegada
        // (incluso si empieza su mensaje diciendo "Lila, es urgente..."), atenderlo siempre por el gestor de Modo No Molestar / Delegación
        if (!isOwnerOrSelf && !msg.key.fromMe && !isGroup && hasDelegatedOrBusyForContact && msgAgeSeconds <= 90) {
          await handleBusyModeAndDelegatedIncoming({ remoteJid, pushName, cleanText, isGroup });
          continue;
        }

        if (!isCommandForLila) {
          if (!msg.key.fromMe && msgAgeSeconds <= 90) {
            await handleBusyModeAndDelegatedIncoming({ remoteJid, pushName, cleanText, isGroup });
          }
          continue;
        }

        // 2. BLOQUEO ESTRICTO DE COMANDOS REPETIDOS O HISTÓRICOS (> 90 segundos)
        if (hasProcessedCommand(msgId)) {
          continue;
        }
        if (msgAgeSeconds > 90) {
          markCommandProcessed(msgId);
          console.log(`[LILA] ⏭️ Ignorando comando antiguo sincronizado (${msgAgeSeconds}s): "${cleanText.slice(0, 40)}"`);
          continue;
        }
        markCommandProcessed(msgId);
        console.log(`[LILA] 📩 Comando recibido en ${remoteJid} (${type}, ${msgAgeSeconds}s): "${cleanText.slice(0, 60)}"`);

        const rawQuery = cleanText.replace(/^lila[,:\s]*/i, "").trim();

        // --- NIVEL 1: MODO CREADOR (SOLO SEÑOR CARLOS) ---
        if (isOwnerOrSelf) {
          if (isGroup && !cloudState.lilaNotificationGroupJid) {
            syncWhatsAppGroups().catch(() => {});
          }

          // Aprendizaje contextual: si el Señor Carlos está dentro del chat 1-a-1 de su hermana y responde "Lila, Perla" o "Lila, Nelly"
          if (!isGroup && (remoteJid.endsWith("@lid") || remoteJid.endsWith("@s.whatsapp.net"))) {
            if (/^(saluda\s+a\s+)?perla[!.]?$/i.test(rawQuery) && !cloudState.learnedContacts["perla"]) {
              cloudState.learnedContacts["perla"] = remoteJid;
              saveCloudState();
            } else if (/^(saluda\s+a\s+)?nelly[!.]?$/i.test(rawQuery) && !cloudState.learnedContacts["nelly"]) {
              cloudState.learnedContacts["nelly"] = remoteJid;
              saveCloudState();
            }
          }

          // Interruptor directo de Modo No Molestar / Modo Ocupado (soporta motivo y duración en minutos u horas)
          if (/^(apaga|desactiva|quita|termina|cancela)\s+(el\s+)?(modo\s+)?(no\s+molestar|ocupado)\b/i.test(rawQuery)) {
            const resText = await executeCloudToolCall("set_busy_mode", { active: false });
            await safeSendMessage(remoteJid, { text: `🤖 *LILA:* ${resText}` }, { quoted: msg });
            continue;
          }
          const busyOnMatch = rawQuery.match(
            /^(?:activa|prende|pon|habilita|enciende)\s+(?:el\s+)?(?:modo\s+)?(no\s+molestar|ocupado)(?:\s+(.*))?$/i
          );
          if (busyOnMatch) {
            const modeKind = busyOnMatch[1].toLowerCase();
            const tail = (busyOnMatch[2] || "").trim();
            let durationMinutes = 0;
            const minsMatch = tail.match(/por\s+(\d+)\s*(?:minuto|minutos|min|mins)\b/i);
            const hoursMatch = tail.match(/por\s+(\d+(?:[.,]\d+)?)\s*(?:hora|horas|h|hr|hrs)\b/i);
            if (minsMatch) durationMinutes = parseInt(minsMatch[1], 10);
            else if (hoursMatch) durationMinutes = Math.round(parseFloat(hoursMatch[1].replace(",", ".")) * 60);

            let reason = modeKind.includes("no") ? "en modo no molestar" : "ocupado en este momento";
            const reasonClean = tail
              .replace(/por\s+\d+(?:[.,]\d+)?\s*(?:minuto|minutos|min|mins|hora|horas|h|hr|hrs)\b/i, "")
              .replace(/^(?:porque|ya\s+que|que|pues)\s+/i, "")
              .replace(/^(?:estoy|voy\s+a\s+estar|estar[eé])\s+/i, "")
              .trim();
            if (reasonClean.length >= 3) {
              reason = reasonClean;
            }
            const resText = await executeCloudToolCall("set_busy_mode", {
              active: true,
              reason,
              durationMinutes,
            });
            await safeSendMessage(remoteJid, { text: `🤖 *LILA:* ${resText}` }, { quoted: msg });
            continue;
          }

          // Interruptor de voz/texto para prender o apagar el Modo Invitado
          if (/(apaga|desactiva|silencia|bloquea).*(modo\s+invitado|invitados|amigos|grupo)/i.test(rawQuery)) {
            cloudState.guestModeEnabled = false;
            saveCloudState();
            await safeSendMessage(
              remoteJid,
              {
                text: "🤖 *LILA:* Modo invitado desactivado, Señor. Solo atenderé sus órdenes.",
              },
              { quoted: msg }
            );
            continue;
          }
          if (/(activa|prende|enciende|habilita).*(modo\s+invitado|invitados|amigos|grupo)/i.test(rawQuery)) {
            cloudState.guestModeEnabled = true;
            saveCloudState();
            await safeSendMessage(
              remoteJid,
              {
                text: `🤖 *LILA:* Modo invitado activo, Señor (límite de ${GUEST_MAX_MSGS_PER_HOUR} mensajes por hora y sin acceso privado).`,
              },
              { quoted: msg }
            );
            continue;
          }

          const query = rawQuery || "Hola Lila, ¿estás activa?";
          const historyKey = remoteJid || "owner_self";
          const sendIntermediate = async (partialText) => {
            if (partialText && partialText.trim()) {
              await safeSendMessage(remoteJid, { text: `🤖 *LILA:* ${partialText.trim()}` }, { quoted: msg });
            }
          };
          if (typeof sock.sendPresenceUpdate === "function") {
            sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
          }
          try {
            const reply = await askLilaCloudAI(query, historyKey, true, sendIntermediate, inlineMedia);
            if (reply && reply.trim()) {
              const voicePrefix = isVoiceNoteCommand ? `🎙️ _"${rawQuery}"_\n\n` : "";
              await safeSendMessage(remoteJid, { text: `🤖 *LILA:* ${voicePrefix}${reply.trim()}` }, { quoted: msg });
            }
          } finally {
            if (typeof sock.sendPresenceUpdate === "function") {
              sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
            }
          }
          continue;
        }

        // --- NIVEL 2: MODO INVITADO / AMIGOS EN GRUPOS (EJ. EIMAR) ---
        if (!cloudState.guestModeEnabled) continue;

        const senderKey = participantJid || remoteJid;
        const rateCheck = checkGuestRateLimit(senderKey);
        if (!rateCheck.allowed) {
          if (rateCheck.limitJustReached) {
            await safeSendMessage(
              remoteJid,
              {
                text: `🤖 *LILA:* Hola ${pushName}, he alcanzado mi límite de ${GUEST_MAX_MSGS_PER_HOUR} respuestas por hora en modo invitado para conservar energía. Por ahora quedo atenta únicamente a mi creador, el Señor Carlos.`,
              },
              { quoted: msg }
            );
          }
          continue;
        }

        const guestQuery = rawQuery || `Hola Lila, soy ${pushName}, preséntate brevemente.`;
        if (typeof sock.sendPresenceUpdate === "function") {
          sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
        }
        try {
          const guestReply = await askLilaGuestAI(guestQuery, pushName, senderKey);
          if (guestReply && guestReply.trim()) {
            await safeSendMessage(remoteJid, { text: `🤖 *LILA:* ${guestReply.trim()}` }, { quoted: msg });
          }
        } finally {
          if (typeof sock.sendPresenceUpdate === "function") {
            sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
          }
        }
      }
    } catch (err) {
      console.error("[LILA] Error controlado en messages.upsert:", err.message);
    }
  });
  } catch (initErr) {
    console.error("[LILA] ⚠️ Error crítico iniciando socket de WhatsApp:", initErr.message);
    connectionStatus = "disconnected";
    lastDisconnectCode = "start_error";
    lastDisconnectAt = Date.now();
    reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
    const nextDelay = Math.min(5000 * Math.pow(2, reconnectAttempts - 1), 30000);
    scheduleWhatsAppReconnect(nextDelay, "start_exception");
  } finally {
    isStartingWhatsApp = false;
  }
}

function requireAuth(req, res, next) {
  const token =
    req.headers["x-lila-key"] ||
    req.query.key ||
    (req.headers.authorization || "").replace("Bearer ", "");
  if (LILA_SECRET_KEY && token !== LILA_SECRET_KEY) {
    return res.status(401).json({ error: "No autorizado." });
  }
  next();
}

function isTimeWithinMinutesWindow(targetHHMM, currentHHMM, maxWindowMinutes = 30) {
  const [th, tm] = String(targetHHMM || "00:00").split(":").map(Number);
  const [ch, cm] = String(currentHHMM || "00:00").split(":").map(Number);
  if (Number.isNaN(th) || Number.isNaN(tm) || Number.isNaN(ch) || Number.isNaN(cm)) return false;
  const targetMins = th * 60 + tm;
  const currentMins = ch * 60 + cm;
  return currentMins >= targetMins && currentMins - targetMins <= maxWindowMinutes;
}

// --- EVALUADOR DE RUTINAS, BRIEFING MATUTINO Y RECORDATORIOS ESCALONADOS (Evita horas pasadas) ---
let isEvaluatingSchedules = false;
async function evaluateSchedules() {
  ensureBusyModeFresh();
  const hasWa = connectionStatus === "connected" && Boolean(sock);
  const hasTg = Boolean(TELEGRAM_BOT_TOKEN && cloudState.telegramChatId);
  if ((!hasWa && !hasTg) || isEvaluatingSchedules) return;
  isEvaluatingSchedules = true;
  try {
    const { dateStr: todayStr, timeStr: currentHHMM } = getColombiaNowParts();

    // 0. Informe Ejecutivo Matutino Automático (07:05 a. m. hora de Colombia)
    if (
      cloudState.lastMorningBriefingDate !== todayStr &&
      isTimeWithinMinutesWindow("07:05", currentHHMM, 35)
    ) {
      const notifyJid = hasWa ? getOwnerNotificationJid() : null;
      if (notifyJid || hasTg) {
        try {
          const briefingText = await generateMorningBriefing();
          let sentAny = false;
          if (notifyJid) {
            try {
              await safeSendMessage(notifyJid, { text: briefingText });
              sentAny = true;
            } catch (waErr) {
              console.error("[LILA] Error enviando Briefing por WhatsApp:", waErr.message);
            }
          }
          if (hasTg) {
            try {
              await sendTelegramMessage(cloudState.telegramChatId, briefingText);
              sentAny = true;
            } catch (tgErr) {
              console.error("[LILA] Error enviando Briefing por Telegram:", tgErr.message);
            }
          }
          if (sentAny) {
            pushMobileInboxAlert({ title: "☀️ Resumen Matutino LILA", body: briefingText, kind: "morning_briefing" });
            cloudState.lastMorningBriefingDate = todayStr;
            saveCloudState();
            console.log(`[LILA] ☀️ Informe Ejecutivo Matutino enviado (${todayStr}).`);
          }
        } catch (bErr) {
          console.error("[LILA] Error generando Informe Matutino:", bErr.message);
        }
      }
    }

    // 0b. Resumen Nocturno Automático (21:30 hora de Colombia, si el Señor Carlos no activó 'Dormir' antes)
    if (
      cloudState.lastNightlyPrepDate !== todayStr &&
      isTimeWithinMinutesWindow("21:30", currentHHMM, 25) &&
      !(cloudState.busyMode?.active && /\b(dorm|descans|acost)\w*/i.test(String(cloudState.busyMode.reason || "")))
    ) {
      const notifyJidN = hasWa ? getOwnerNotificationJid() : null;
      if (notifyJidN || hasTg) {
        try {
          let nightlyText = generateNightlyPrepBriefing();
          const beforeSleepRems = (cloudState.contextReminders || []).filter((r) => r.trigger === "before_sleep");
          if (beforeSleepRems.length > 0) {
            nightlyText += "\n\n📌 *Recordatorios antes de dormir:*\n" + beforeSleepRems.map((r) => `• ${r.text}`).join("\n");
          }
          if (notifyJidN) await safeSendMessage(notifyJidN, { text: nightlyText }).catch(() => {});
          if (hasTg) await sendTelegramMessage(cloudState.telegramChatId, nightlyText).catch(() => {});
          pushMobileInboxAlert({ title: "🌙 Preparación de Mañana", body: nightlyText, kind: "nightly_prep" });
          cloudState.lastNightlyPrepDate = todayStr;
          saveCloudState();
          console.log(`[LILA] 🌙 Resumen Nocturno enviado (${todayStr}).`);
        } catch (nErr) {
          console.error("[LILA] Error enviando Resumen Nocturno:", nErr.message);
        }
      }
    }

    let changed = false;
    for (const item of schedules) {
      if (!item.active) continue;

      if (item.pauseUntil && todayStr < item.pauseUntil) continue;
      if (item.pauseUntil && todayStr >= item.pauseUntil) {
        item.pauseUntil = null;
        changed = true;
      }

      if (item.specificDate && item.specificDate !== todayStr) continue;

      // Para recordatorios únicos (!item.recurring) damos 180 min de margen por si Render reinició; para rutinas diarias, 45 min
      const windowMins = item.recurring ? 45 : 180;
      if (isTimeWithinMinutesWindow(item.time, currentHHMM, windowMins) && item.lastSentDate !== todayStr) {
        const isOwnerNotification =
          Boolean(item.parentEventId) ||
          isSelfOrOwnerTarget(item.target) ||
          isSelfOrOwnerTarget(item.contactName);
        let jid = isOwnerNotification ? getOwnerNotificationJid() : toWhatsAppJid(item.target);
        if (!jid && (!item.recurring || /señor carlos/i.test(String(item.message || "")))) {
          jid = getOwnerNotificationJid();
        }
        if (!jid) continue;

        let finalMessage = item.message;
        if (item.useAI && !isOwnerNotification) {
          finalMessage = await generateSafeRoutineMessage(
            item.target,
            item.message,
            item.nextRunExtraNote || null,
            item.recentGreetings || []
          );
        } else if (!item.useAI && !isOwnerNotification && item.nextRunExtraNote) {
          finalMessage = `${item.message} Por cierto: ${item.nextRunExtraNote}`;
        } else if (isOwnerNotification && !/^[📅⚠️🔔⏰🤖]/.test(String(finalMessage).trim())) {
          finalMessage = `⏰ *Recordatorio LILA:* ${finalMessage}`;
        }

        try {
          let delivered = false;
          if (hasWa && jid) {
            try {
              await safeSendMessage(jid, { text: finalMessage }, { ensureFreshSession: !isOwnerNotification });
              delivered = true;
            } catch (waErr) {
              console.error("Error enviando rutina por WhatsApp:", waErr.message);
            }
          }
          if (isOwnerNotification && hasTg) {
            try {
              await sendTelegramMessage(cloudState.telegramChatId, finalMessage);
              delivered = true;
            } catch (tgErr) {
              console.error("Error enviando rutina por Telegram:", tgErr.message);
            }
          }
          if (!delivered) continue;
          item.lastSentDate = todayStr;
          if (item.nextRunExtraNote) {
            item.nextRunExtraNote = null;
          }
          if (item.recurring && !isOwnerNotification) {
            if (!Array.isArray(item.recentGreetings)) item.recentGreetings = [];
            item.recentGreetings.push(finalMessage);
            if (item.recentGreetings.length > 5) {
              item.recentGreetings.splice(0, item.recentGreetings.length - 5);
            }
          }
          if (!item.recurring) item.active = false;
          changed = true;
          console.log(`[LILA] ✅ Recordatorio/Rutina enviada a ${jid}: ${finalMessage}`);
        } catch (e) {
          console.error("Error ejecutando rutina:", e.message);
        }
      }
    }
    if (changed) saveSchedules();
  } finally {
    isEvaluatingSchedules = false;
  }
}

// Clasificador inteligente de correos entrantes (0 tokens para publicidad, detección OTP y auto-registro financiero)
function classifyIncomingEmail({ from = "", subject = "", snippet = "", account = "Personal" }) {
  const combined = `${from} ${subject} ${snippet}`.toLowerCase();
  const headerCombined = `${from} ${subject}`.toLowerCase();

  // 1. Detectar si contiene un código de verificación / OTP de seguridad
  const isSecurityOrOtp =
    /\b(c[oó]digo|verificaci[oó]n|seguridad|otp|clave\s+din[aá]mica|token|acceso|autenticaci[oó]n|iniciar\s+sesi[oó]n|recuperaci[oó]n)\b/i.test(
      combined
    );
  let otpCode = null;
  if (isSecurityOrOtp) {
    const codeMatch =
      `${subject} ${snippet}`.match(/(?:c[oó]digo|code|clave|pin|token|es)[:\s-]*([0-9]{4,8})\b/i) ||
      `${subject} ${snippet}`.match(/\b([0-9]{6})\b/);
    if (codeMatch) {
      otpCode = codeMatch[1];
    }
  }

  // 2. Detectar notificación bancaria / transferencia (Nequi, Bancolombia, DaviPlata, PSE)
  const isBankOrFinance =
    /\b(nequi|bancolombia|daviplata|pse|transferencia|enviaste|recibiste|pagaste|compra\s+aprobada|comprobante\s+de\s+pago)\b/i.test(
      combined
    );
  let financeData = null;
  if (isBankOrFinance) {
    const moneyMatch = `${subject} ${snippet}`.match(/\$\s*([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{2})?|[0-9]{4,9})/);
    if (moneyMatch) {
      const numVal = parseColombianAmount(moneyMatch[1]);
      if (numVal >= 500) {
        const isIncome = /\b(recibiste|abono|te\s+enviaron|transferencia\s+recibida)\b/i.test(combined);
        const destMatch = `${subject} ${snippet}`.match(/(?:a|en|comercio|para)\s+([A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚáéíóúñÑ0-9\s.]{2,28})/);
        financeData = {
          numericAmount: numVal,
          amount: formatColombianPesos(numVal),
          type: isIncome ? "ingreso" : "gasto",
          to: destMatch ? destMatch[1].trim() : from.split("<")[0].trim() || "Movimiento Bancario",
          description: subject,
        };
      }
    }
  }

  // 3. Prioridad alta (Universidad, ICETEX, seguridad, bancos) -> NUNCA es spam
  const isHighPriority =
    account === "Uniguajira" ||
    isSecurityOrOtp ||
    isBankOrFinance ||
    /\b(uniguajira|\.edu\.co|universidad|icetex|parcial|examen|calificaci[oó]n|nota|profesor|docente|entrega|urgente|factura)\b/i.test(
      combined
    );

  // 4. Filtro heurístico anti-spam y promociones (0 tokens, silencio en WhatsApp)
  const spamKeywords = [
    "newsletter",
    "promocion",
    "promoción",
    "descuento",
    "oferta",
    "mercadolibre",
    "mercado libre",
    "linkedin",
    "pinterest",
    "tiktok",
    "facebook",
    "instagram",
    "publicidad",
    "unsubscribe",
    "darse de baja",
    "cancelar suscripción",
    "suscripcion",
    "cupón",
    "cupon",
    "temu",
    "aliexpress",
    "shein",
    "duolingo",
    "quora",
  ];
  const matchesSpam = spamKeywords.some((kw) => headerCombined.includes(kw) || combined.includes(kw));
  const isSpam = !isHighPriority && matchesSpam;

  return {
    isSpam,
    isHighPriority,
    otpCode,
    financeData,
  };
}

// Vigía proactivo de Gmail en la nube (Filtra spam con 0 tokens, extrae OTP, registra finanzas y avisa al grupo LILA)
async function pollGmailProactively() {
  const hasWa = connectionStatus === "connected" && Boolean(sock);
  const hasTg = Boolean(TELEGRAM_BOT_TOKEN && cloudState.telegramChatId);
  if (!hasWa && !hasTg) return;
  if (hasWa && !cloudState.lilaNotificationGroupJid) {
    await syncWhatsAppGroups();
  }
  const notifyJid = hasWa ? getOwnerNotificationJid() : null;
  if (!notifyJid && !hasTg) return;

  const accounts = [];
  const pCreds = resolveGmailAccountCreds("Personal");
  const uCreds = resolveGmailAccountCreds("Uniguajira");
  if (pCreds) accounts.push(["Personal", pCreds]);
  if (uCreds) accounts.push(["Uniguajira", uCreds]);

  for (const [accName, creds] of accounts) {
    try {
      const res = await queryGmailAccountLive(accName, creds, "is:unread newer_than:1d", 3);
      if (res && res.emails.length > 0) {
        for (const email of res.emails) {
          if (!cloudState.notifiedEmailIds.includes(email.id)) {
            cloudState.notifiedEmailIds.push(email.id);
            if (cloudState.notifiedEmailIds.length > 100) cloudState.notifiedEmailIds.shift();
            cloudState.lastEmailContext = email;
            if (!Array.isArray(cloudState.recentFetchedEmails)) cloudState.recentFetchedEmails = [];
            cloudState.recentFetchedEmails = [
              email,
              ...cloudState.recentFetchedEmails.filter((x) => x.id !== email.id),
            ].slice(0, 20);
            saveCloudState();

            recentEmails.push({
              from: email.from,
              subject: email.subject,
              snippet: email.snippet,
              account: accName,
              time: new Date().toISOString(),
            });
            if (recentEmails.length > 20) recentEmails.shift();

            const classification = classifyIncomingEmail({
              from: email.from,
              subject: email.subject,
              snippet: email.snippet,
              account: accName,
            });

            // Si es un movimiento financiero de Nequi/Bancolombia, registrarlo automáticamente en MongoDB Atlas
            if (classification.financeData) {
              await recordFinanceTransaction({
                from: email.from,
                to: classification.financeData.to,
                amount: classification.financeData.amount,
                numericAmount: classification.financeData.numericAmount,
                type: classification.financeData.type,
                category: "bancos",
                description: classification.financeData.description,
                rawText: email.snippet,
                source: `gmail_${accName.toLowerCase()}`,
                emailId: email.id,
              });
            }

            // Si es publicidad/spam, lo silenciamos y lo agrupamos para 1 sola mención en el briefing matutino
            if (classification.isSpam) {
              const senderLabel = String(email.from || "Promociones").split("<")[0].replace(/["']/g, "").trim() || "Promociones";
              if (!Array.isArray(cloudState.filteredSpamDigest)) cloudState.filteredSpamDigest = [];
              cloudState.filteredSpamDigest.push({ sender: senderLabel, subject: email.subject, account: accName });
              if (cloudState.filteredSpamDigest.length > 40) cloudState.filteredSpamDigest.shift();
              saveCloudState();
              console.log(`[LILA Gmail] 🔇 Correo publicitario filtrado y agrupado (${accName}): "${email.subject}" de ${senderLabel}`);
              continue;
            }

            // Horario nocturno (22:30 - 07:00): retener correos no urgentes para el briefing matutino (OTP y bancos pasan siempre)
            if (isQuietHoursNow() && !classification.otpCode && !classification.financeData && !classification.isHighPriority) {
              const senderLabel = String(email.from || "").split("<")[0].replace(/["']/g, "").trim() || email.from;
              if (!Array.isArray(cloudState.overnightDigest)) cloudState.overnightDigest = [];
              cloudState.overnightDigest.push({ account: accName, from: senderLabel, subject: email.subject });
              if (cloudState.overnightDigest.length > 15) cloudState.overnightDigest.shift();
              saveCloudState();
              console.log(`[LILA Gmail] 🌙 Correo no urgente retenido hasta las 7:05 a. m. (${accName}): "${email.subject}"`);
              continue;
            }

            const summary = await askLilaCloudAI(
              `Correo nuevo en '${accName}' del Señor Carlos.\nDe: ${email.from}\nAsunto: ${email.subject}\nContenido: ${email.snippet}\nRedacta un aviso de máximo 2 líneas con ortografía impecable.`,
              "routine",
              false
            );
            const otpLine = classification.otpCode ? `\n🔑 *Código de verificación:* \`${classification.otpCode}\`` : "";
            const finLine = classification.financeData
              ? `\n💰 *Registrado en Finanzas:* ${classification.financeData.type.toUpperCase()} de ${classification.financeData.amount}`
              : "";
            const alertText = `📧 *Nuevo Correo (${accName})*\n*De:* ${email.from}\n*Asunto:* ${email.subject}${otpLine}${finLine}\n\n🤖 *LILA:* ${summary}`;
            pushMobileInboxAlert({
              title: `📧 Correo (${accName}): ${email.subject}`,
              body: alertText,
              kind: "gmail",
              addToChat: true,
            });
            if (notifyJid) {
              try {
                await safeSendMessage(notifyJid, { text: alertText });
              } catch (waMailErr) {
                console.error("[LILA Gmail] Error enviando alerta a WhatsApp:", waMailErr.message);
              }
            }
            if (hasTg) {
              try {
                await sendTelegramMessage(cloudState.telegramChatId, alertText);
              } catch (tgMailErr) {
                console.error("[LILA Gmail] Error enviando alerta a Telegram:", tgMailErr.message);
              }
            }
          }
        }
      }
    } catch (_) {}
  }
}

// --- WATCHDOG 24/7 (VIGILANTE DE AUTO-REPARACIÓN SILENCIOSA PARA WHATSAPP, MONGODB Y MEMORIA RENDER) ---
async function runWatchdogCheck() {
  try {
    // 1. Si MongoDB se desconectó, reintentar conexión
    if (!isMongoConnected && MongoClient && MONGODB_URI) {
      console.log("[LILA Watchdog] 🍃 Reintentando reconexión a MongoDB Atlas...");
      await initMongo();
    }

    // 2. Detector activo de Socket Zombi: cada 10 min verificar con timeout de 10s que el WebSocket de WhatsApp responda de verdad
    if (
      connectionStatus === "connected" &&
      sock &&
      !isStartingWhatsApp &&
      Date.now() - lastWatchdogProbeAt > 10 * 60 * 1000
    ) {
      lastWatchdogProbeAt = Date.now();
      const wsClosed = sock.ws && typeof sock.ws.isClosed === "boolean" ? sock.ws.isClosed : false;
      if (wsClosed) {
        console.warn("[LILA Watchdog] 🧟 Socket Zombi detectado (ws.isClosed=true); reconectando...");
        await autoHealWhatsApp("zombie_ws_closed", 8000, true);
      } else if (typeof sock.sendPresenceUpdate === "function" && Date.now() - lastDecryptedInboundAt > 15 * 60 * 1000) {
        try {
          await Promise.race([
            sock.sendPresenceUpdate("available"),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Watchdog presence timeout")), 10000)),
          ]);
        } catch (probeErr) {
          console.warn(`[LILA Watchdog] 🧟 Socket Zombi detectado (${probeErr.message}); reciclando conexión...`);
          await autoHealWhatsApp("zombie_probe_timeout", 8000, true);
        }
      }
    }

    // 2.5 Si WhatsApp lleva > 45s en 'disconnected' y no hay ningún reintento ni arranque activo, auto-reparar
    if (
      connectionStatus === "disconnected" &&
      !isStartingWhatsApp &&
      !reconnectTimer &&
      (!lastDisconnectAt || Date.now() - lastDisconnectAt > 45000)
    ) {
      console.log("[LILA Watchdog] 🛠️ WhatsApp detectado inactivo sin temporizador; ejecutando auto-reparación...");
      await autoHealWhatsApp("watchdog", 8000);
    }

    // 3. Si WhatsApp lleva más de 3 minutos caído sin lograr reconectar, avisar al Señor Carlos por Telegram (máx. 1 vez cada 30 min)
    if (
      connectionStatus === "disconnected" &&
      lastDisconnectAt &&
      Date.now() - lastDisconnectAt > 3 * 60 * 1000 &&
      cloudState.telegramChatId &&
      Date.now() - lastTelegramDisconnectAlertAt > 30 * 60 * 1000
    ) {
      lastTelegramDisconnectAlertAt = Date.now();
      await sendTelegramMessage(
        cloudState.telegramChatId,
        `⚠️ Señor Carlos, detecté que WhatsApp lleva más de 3 minutos desconectado (código: ${lastDisconnectCode || "red"}). Sigo intentando reconectar automáticamente; si desea forzar una reparación inmediata escríbame aquí: "Lila, repara WhatsApp".`
      );
    }

    // 4. Purga automática si la memoria RSS supera 260 MB en Render (límite 512 MB)
    const { rssMb } = getMemoryAndUptimeSummary();
    if (rssMb > 260) {
      const purged = purgeStaleRamCaches();
      console.log(`[LILA Watchdog] 🧹 Memoria alta (${rssMb} MB); purgadas ${purged} entradas de caché.`);
    }
  } catch (err) {
    console.error("[LILA Watchdog] Error controlado:", err.message);
  }
}

setInterval(evaluateSchedules, 30 * 1000);
setInterval(pollGmailProactively, 5 * 60 * 1000);
setInterval(runWatchdogCheck, 60 * 1000);
setInterval(() => {
  purgeStaleRamCaches();
}, 30 * 60 * 1000);

// Auto-keepalive con timeout estricto
setInterval(() => {
  const selfUrl = process.env.RENDER_EXTERNAL_URL || "https://lila-server-3vxd.onrender.com";
  fetchWithTimeout(`${selfUrl}/ping`, {}, 8000).catch(() => {});
}, 10 * 60 * 1000);

// --- RUTAS HTTP ---

app.get("/ping", async (req, res) => {
  evaluateSchedules().catch(() => {});
  res.json({
    ok: true,
    status: "online",
  });
});

// Endpoint ultra-liviano (~25 bytes) para que LILA Desk consulte comandos remotos y Modo No Molestar sin gastar ancho de banda en Render
app.get("/desk-poll", requireAuth, (req, res) => {
  ensureBusyModeFresh();
  lastDeskSeenAt = Date.now();
  const nowMs = Date.now();
  const validCmds = [];
  while (pendingDeskCommands.length > 0) {
    const c = pendingDeskCommands.shift();
    if (!c?.expiresAt || c.expiresAt > nowMs) validCmds.push(c);
  }
  res.json({
    dnd: Boolean(cloudState.busyMode?.active),
    cmds: validCmds,
  });
});

// Canal SSE en tiempo real (< 1s) para empujar órdenes al portátil al instante sin polling frecuente
app.get("/desk-stream", requireAuth, (req, res) => {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  lastDeskSeenAt = Date.now();
  deskSseClients.add(res);
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, dnd: Boolean(cloudState.busyMode?.active) })}\n\n`);

  // Entregar inmediatamente cualquier orden que haya quedado en cola durante una reconexión
  const nowMs = Date.now();
  while (pendingDeskCommands.length > 0) {
    const c = pendingDeskCommands.shift();
    if (!c?.expiresAt || c.expiresAt > nowMs) {
      try {
        res.write(`event: command\ndata: ${JSON.stringify(c)}\n\n`);
      } catch (_) {}
    }
  }

  const heartbeat = setInterval(() => {
    lastDeskSeenAt = Date.now();
    try {
      res.write(": ping\n\n");
    } catch (_) {
      clearInterval(heartbeat);
      deskSseClients.delete(res);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    deskSseClients.delete(res);
  });
});

app.get("/status", requireAuth, async (req, res) => {
  const loc =
    cloudState.currentLocation?.placeName ||
    (cloudState.currentLocation?.wifiSsid ? `Wi-Fi: ${cloudState.currentLocation.wifiSsid}` : "Riohacha / Hatonuevo");
  const mem = getMemoryAndUptimeSummary();
  const deskInfo = getDeskStatusInfo();
  res.json({
    ok: true,
    service: "LILA Cloud",
    whatsapp: connectionStatus,
    connectedNumber,
    lastDisconnectCode,
    memoryRssMb: mem.rssMb,
    uptime: mem.uptimeStr,
    location: loc,
    busyMode: cloudState.busyMode,
    deskOnline: deskInfo.online,
    deskStatus: deskInfo.label,
    telegramLinked: Boolean(cloudState.telegramChatId),
    mongoConnected: isMongoConnected,
    gmailSynced: {
      Personal: Boolean(cloudState.gmailOAuth?.Personal),
      Uniguajira: Boolean(cloudState.gmailOAuth?.Uniguajira),
    },
    activeTasksCount: cloudState.agendaTasks.filter((t) => !t.completed).length,
    activeSchedulesCount: schedules.filter((s) => s.active).length,
  });
});

app.get("/messages", requireAuth, (req, res) => {
  const rawContact = String(req.query.contact || "").trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 50);
  let filtered = [...inboxMessages];

  if (rawContact) {
    const lowerQ = rawContact.toLowerCase();
    const resolved = resolveContactTarget(rawContact);
    const resolvedJid = resolved.ok ? resolved.jid : null;
    filtered = filtered.filter((m) => {
      const mFrom = String(m.from || "").toLowerCase();
      const mJid = String(m.jid || "").toLowerCase();
      return (
        mFrom.includes(lowerQ) ||
        mJid.includes(lowerQ) ||
        (resolvedJid && mJid.includes(resolvedJid.split("@")[0]))
      );
    });
  }

  res.json(filtered.slice(-limit));
});

// Sincronización bidireccional LILA Desk ↔ LILA Server (Contactos, Agenda, Modo No Molestar y Control Remoto)
function drainValidPendingDeskCommands() {
  const nowMs = Date.now();
  const valid = [];
  while (pendingDeskCommands.length > 0) {
    const c = pendingDeskCommands.shift();
    if (!c?.expiresAt || c.expiresAt > nowMs) valid.push(c);
  }
  return valid;
}

app.get("/sync", requireAuth, (req, res) => {
  ensureBusyModeFresh();
  lastDeskSeenAt = Date.now();
  const commandsToDeliver = drainValidPendingDeskCommands();
  res.json({
    ok: true,
    schedules: schedules.filter((s) => s.active),
    agendaTasks: cloudState.agendaTasks.filter((t) => !t.completed),
    learnedContacts: cloudState.learnedContacts,
    currentLocation: cloudState.currentLocation,
    busyMode: cloudState.busyMode,
    pendingDeskCommands: commandsToDeliver,
    recentEmails: recentEmails.slice(-10),
  });
});

app.post("/sync", requireAuth, (req, res) => {
  try {
    ensureBusyModeFresh();
    lastDeskSeenAt = Date.now();
    const { contacts, gmailOAuth, location, agendaTasks } = req.body || {};
    if (contacts && typeof contacts === "object") {
      for (const [k, v] of Object.entries(contacts)) {
        const cleanK = String(k).toLowerCase().trim();
        if (cleanK && cleanK !== "hermana" && v) {
          learnContactEntry(cleanK, v, false);
        }
      }
    }
    if (gmailOAuth && typeof gmailOAuth === "object") {
      if (gmailOAuth.Personal) cloudState.gmailOAuth.Personal = gmailOAuth.Personal;
      if (gmailOAuth.Uniguajira) cloudState.gmailOAuth.Uniguajira = gmailOAuth.Uniguajira;
    }
    if (location && typeof location === "object") {
      cloudState.currentLocation = { ...cloudState.currentLocation, ...location, updatedAt: new Date().toISOString() };
    }
    if (Array.isArray(agendaTasks)) {
      for (const t of agendaTasks) {
        if (t?.title && t?.dueDate && !cloudState.agendaTasks.some((x) => x.title === t.title && x.dueDate === t.dueDate)) {
          createAgendaEventWithReminders(t);
        }
      }
    }
    saveCloudState();
    const commandsToDeliver = drainValidPendingDeskCommands();
    res.json({
      ok: true,
      schedules: schedules.filter((s) => s.active),
      agendaTasks: cloudState.agendaTasks.filter((t) => !t.completed),
      learnedContacts: cloudState.learnedContacts,
      busyMode: cloudState.busyMode,
      currentLocation: cloudState.currentLocation || {},
      quickNotes: Array.isArray(cloudState.quickNotes) ? cloudState.quickNotes.slice(0, 12) : [],
      universitySchedule: Array.isArray(cloudState.universitySchedule) ? cloudState.universitySchedule : [],
      savedPlaces: Array.isArray(cloudState.savedPlaces) ? cloudState.savedPlaces : [],
      pendingDeskCommands: commandsToDeliver,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/send-whatsapp-image", requireAuth, async (req, res) => {
  try {
    const target = String(req.body?.target || "").trim();
    const caption = String(req.body?.caption || "").trim();
    const rawB64 = String(req.body?.imageBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
    if (!target || !rawB64) {
      return res.status(400).json({ ok: false, error: "Falta destinatario o imagen." });
    }
    const targetJid = resolveContactJid(target);
    if (!targetJid) {
      return res.status(404).json({ ok: false, error: `No encontré el contacto o grupo '${target}'.` });
    }
    await safeSendMessage(targetJid, { image: Buffer.from(rawB64, "base64"), caption });
    return res.json({ ok: true, target, message: `Imagen enviada a ${target} por WhatsApp.` });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/desk-command-result", requireAuth, async (req, res) => {
  try {
    const { id, command, result, source, imageBase64 } = req.body || {};
    const cleanResult = String(result || "Ejecutado exitosamente.").trim();

    // Si la orden vino de la App Móvil y hay una petición esperando el resultado en vivo, resolverla al instante
    if (id && pendingDeskResultWaiters.has(id)) {
      const waiter = pendingDeskResultWaiters.get(id);
      clearTimeout(waiter.timer);
      pendingDeskResultWaiters.delete(id);
      waiter.resolve({ text: cleanResult, imageBase64: imageBase64 || null });
    }

    // Solo notificar por WhatsApp/Telegram si la orden NO salió de la App Móvil (evita spam y eco)
    if (source !== "mobile_app") {
      const notifyJid = getOwnerNotificationJid();
      const reportText = `💻 *Reporte de LILA Desk (Portátil):*\n• *Orden:* "${command || "Comando remoto"}"\n• *Resultado:* ${cleanResult}`;
      if (notifyJid && connectionStatus === "connected" && sock) {
        await safeSendMessage(notifyJid, { text: reportText });
      }
      if (cloudState.telegramChatId) {
        await sendTelegramMessage(cloudState.telegramChatId, reportText);
      }
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/agenda", requireAuth, (req, res) => {
  const { title, dueDate, dueTime = "07:00", notes = "" } = req.body || {};
  if (!title || !dueDate) return res.status(400).json({ success: false, error: "Faltan title o dueDate." });
  const result = createAgendaEventWithReminders({ title, dueDate, dueTime, notes });
  res.json({ success: true, ...result });
});

app.post("/agenda/update", requireAuth, (req, res) => {
  const { taskQuery, title, action = "complete", newDueDate = null, newDueTime = null, newNotes = null } = req.body || {};
  const result = updateOrCompleteAgendaTask({
    taskQuery: taskQuery || title || "",
    action,
    newDueDate,
    newDueTime,
    newNotes,
  });
  if (!result.ok) return res.status(404).json({ success: false, error: result.error });
  res.json({ success: true, ...result });
});

app.post("/send", requireAuth, async (req, res) => {
  try {
    const target = req.body.contact || req.body.number;
    const message = req.body.message;
    if (!target || !message) return res.status(400).json({ success: false, error: "Faltan parámetros." });
    const resolved = await resolveContactTargetAsync(target);
    if (!resolved.ok) return res.status(400).json({ success: false, ambiguous: Boolean(resolved.ambiguous), error: resolved.error });
    await safeSendMessage(resolved.jid, { text: String(message) });
    return res.json({ success: true, to: resolved.jid, contactName: resolved.canonicalName });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/schedule", requireAuth, async (req, res) => {
  const { target, message, time, specificDate = null, recurring = false, useAI = false } = req.body;
  if (!target || !message || !time) return res.status(400).json({ success: false, error: "Faltan parámetros." });
  const resolved = await resolveContactTargetAsync(target);
  if (!resolved.ok && resolved.ambiguous) return res.status(400).json({ success: false, ambiguous: true, error: resolved.error });

  const { dateStr: todayStr, timeStr: currentHHMM } = getColombiaNowParts();
  const cleanTime = String(time || "07:00").trim().padStart(5, "0");
  const isRecurring = Boolean(recurring);
  let finalDate = specificDate || null;
  let initialLastSentDate = null;

  if (!finalDate && cleanTime <= currentHHMM) {
    if (isRecurring) {
      initialLastSentDate = todayStr;
    } else {
      finalDate = addDaysToDateStr(todayStr, 1);
    }
  }

  const newItem = {
    id: Date.now().toString(36),
    target: resolved.ok ? resolved.jid : target,
    contactName: resolved.canonicalName || target,
    message,
    time: cleanTime,
    specificDate: finalDate,
    recurring: isRecurring,
    useAI: Boolean(useAI),
    pauseUntil: null,
    active: true,
    lastSentDate: initialLastSentDate,
  };
  schedules.push(newItem);
  saveSchedules();
  res.json({ success: true, schedule: newItem });
});

app.get("/schedules", requireAuth, (req, res) => {
  res.json({
    schedules: schedules.filter((s) => s.active),
    agendaTasks: cloudState.agendaTasks.filter((t) => !t.completed),
  });
});

app.post("/schedule/cancel", requireAuth, (req, res) => {
  const target = String(req.body.target || "").toLowerCase().trim();
  const pauseUntil = req.body.pauseUntil ? String(req.body.pauseUntil).trim() : null;
  let removed = 0;
  for (const s of schedules) {
    if (!s.active) continue;
    if (!target || String(s.target).includes(target) || String(s.contactName).toLowerCase().includes(target)) {
      if (pauseUntil) s.pauseUntil = pauseUntil;
      else s.active = false;
      removed++;
    }
  }
  saveSchedules();
  res.json({ success: true, removed, pausedUntil: pauseUntil });
});

app.post("/gmail-alert", requireAuth, async (req, res) => {
  try {
    const { from, subject, snippet, account = "Gmail" } = req.body;
    recentEmails.push({ from, subject, snippet, account, time: new Date().toISOString() });
    if (recentEmails.length > 20) recentEmails.shift();

    if (!cloudState.lilaNotificationGroupJid) {
      await syncWhatsAppGroups();
    }
    const notifyJid = getOwnerNotificationJid();
    if (!notifyJid || connectionStatus !== "connected" || !sock) return res.status(503).json({ success: false });

    const summary = await askLilaCloudAI(
      `Llegó un correo nuevo a '${account}'.\nDe: ${from}\nAsunto: ${subject}\nContenido: ${snippet}\nHaz un aviso de máximo 2 líneas con ortografía impecable.`,
      "routine",
      false
    );
    const deskMailAlert = `📧 *Nuevo Correo (${account})*\n*De:* ${from}\n*Asunto:* ${subject}\n\n🤖 *LILA:* ${summary}`;
    pushMobileInboxAlert({
      title: `📧 Correo (${account}): ${subject}`,
      body: deskMailAlert,
      kind: "gmail",
      addToChat: true,
    });
    await safeSendMessage(notifyJid, { text: deskMailAlert });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/qr", requireAuth, (req, res) => {
  if (connectionStatus === "connected") {
    return res.send(`<html><body style="background:#0f0f17;color:#fff;font-family:sans-serif;text-align:center;padding-top:60px;">
      <h1 style="color:#4ade80;">✅ LILA Cloud Conectado 24/7</h1>
      <p>Número vinculado: <b>+${connectedNumber}</b></p>
      <p style="color:#aaa;font-size:14px;">Para evitar escanear el QR en futuras actualizaciones, puedes copiar tu sesión segura en <a style="color:#38bdf8;" href="/export-session?key=${LILA_SECRET_KEY}">/export-session</a> y pegarla en la variable <code>SESSION_DATA</code> de Render.</p>
    </body></html>`);
  }
  if (latestQrDataUrl) {
    return res.send(`<html><head><meta http-equiv="refresh" content="15"></head>
      <body style="background:#0f0f17;color:#fff;font-family:sans-serif;text-align:center;padding-top:40px;">
        <h2 style="color:#ec4899;">📱 Vincula tu WhatsApp con LILA</h2>
        <img src="${latestQrDataUrl}" style="border:8px solid white;border-radius:12px;width:280px;height:280px;"/>
      </body></html>`);
  }
  res.send(`<html><head><meta http-equiv="refresh" content="4"></head><body style="background:#0f0f17;color:#fff;font-family:sans-serif;text-align:center;padding-top:60px;"><h2>⏳ Generando código QR...</h2></body></html>`);
});

// Endpoint seguro para exportar la sesión y guardarla en Render Environment (SESSION_DATA)
app.get("/export-session", requireAuth, (req, res) => {
  const credsPath = path.join(AUTH_FOLDER, "creds.json");
  if (fs.existsSync(credsPath)) {
    const raw = fs.readFileSync(credsPath, "utf-8");
    const b64 = Buffer.from(raw, "utf-8").toString("base64");
    return res.json({ ok: true, session_data: b64 });
  }
  return res.status(404).json({ ok: false, error: "Aún no se ha vinculado WhatsApp o no existe creds.json." });
});

// Endpoint para reiniciar la sesión de WhatsApp limpiamente si hay conflicto de llaves
app.get("/reset-session", requireAuth, async (req, res) => {
  try {
    if (sock) {
      try { sock.logout(); } catch (_) {}
      try { sock.end(); } catch (_) {}
      sock = null;
    }
    if (fs.existsSync(AUTH_FOLDER)) {
      fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
    }
    await clearAuthFromMongo();
    cloudState.sessionResetPendingQr = true;
    await saveCloudState(true);
    sentMessagesCache.clear();
    connectionStatus = "initializing";
    setTimeout(startWhatsApp, 2000);
    res.json({ ok: true, message: "Sesión reiniciada limpiamente. Abre /qr para escanear el nuevo código." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- BOT DE TELEGRAM 24/7 (SIN CIFRADO SIGNAL NI QR) ---
let telegramOffset = 0;
async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  try {
    await fetchWithTimeout(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
      },
      12000
    );
  } catch (err) {
    console.error("[LILA Telegram] Error enviando mensaje:", err.message);
  }
}

async function sendTelegramChatAction(chatId, action = "typing") {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  try {
    await fetchWithTimeout(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendChatAction`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, action }),
      },
      4000
    );
  } catch (_) {}
}

async function downloadTelegramFileBuffer(fileId) {
  if (!TELEGRAM_BOT_TOKEN || !fileId) return null;
  const infoRes = await fetchWithTimeout(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`,
    {},
    12000
  );
  if (!infoRes.ok) return null;
  const infoData = await infoRes.json();
  const filePath = infoData?.result?.file_path;
  if (!filePath) return null;
  const dlRes = await fetchWithTimeout(
    `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`,
    {},
    20000
  );
  if (!dlRes.ok) return null;
  const arrBuf = await dlRes.arrayBuffer();
  return Buffer.from(arrBuf);
}

async function transcribeRawAudioBuffer(audioBuffer, mimeType = "audio/ogg") {
  if (!audioBuffer || audioBuffer.length === 0) return null;
  const cleanMime = String(mimeType || "audio/ogg").split(";")[0].trim() || "audio/ogg";
  if (GROQ_API_KEY && typeof FormData !== "undefined" && typeof Blob !== "undefined") {
    try {
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: cleanMime }), "tg_voice.ogg");
      form.append("model", "whisper-large-v3-turbo");
      form.append("language", "es");
      form.append("response_format", "json");
      const res = await fetchWithTimeout(
        "https://api.groq.com/openai/v1/audio/transcriptions",
        { method: "POST", headers: { Authorization: `Bearer ${GROQ_API_KEY}` }, body: form },
        18000
      );
      if (res.ok) {
        const d = await res.json();
        const t = String(d?.text || "").trim();
        if (t) return t;
      } else {
        const errBody = await res.text().catch(() => "");
        console.warn(`[LILA Telegram STT] Groq HTTP ${res.status}: ${errBody.slice(0, 180)}`);
      }
    } catch (groqErr) {
      console.warn(`[LILA Telegram STT] Groq falló, intentando Gemini: ${groqErr.message}`);
    }
  }
  // Respaldo multimodal con Gemini 2.5 Flash
  if (GEMINI_API_KEY) {
    try {
      const base64Audio = audioBuffer.toString("base64");
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { inlineData: { mimeType: cleanMime, data: base64Audio } },
                  { text: "Transcribe exactamente lo que se dice en esta nota de voz en español. Devuelve ÚNICAMENTE el texto transcrito, sin comillas ni explicaciones." },
                ],
              },
            ],
            generationConfig: { temperature: 0.1, maxOutputTokens: 300 },
          }),
        },
        20000
      );
      if (res.ok) {
        const d = await res.json();
        const text = (d?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(" ").trim();
        if (text) return text;
      } else {
        const errBody = await res.text().catch(() => "");
        console.warn(`[LILA Telegram STT] Gemini HTTP ${res.status}: ${errBody.slice(0, 180)}`);
      }
    } catch (gemErr) {
      console.warn(`[LILA Telegram STT] Gemini falló: ${gemErr.message}`);
    }
  }
  return null;
}

async function pollTelegramUpdates() {
  if (!TELEGRAM_BOT_TOKEN) return;
  try {
    const res = await fetchWithTimeout(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${telegramOffset}&timeout=20`,
      {},
      28000
    );
    if (res.ok) {
      const data = await res.json();
      const envOwnerChatId = String(process.env.TELEGRAM_OWNER_CHAT_ID || "").trim();
      for (const update of data.result || []) {
        telegramOffset = update.update_id + 1;
        const msg = update.message;
        if (!msg || !msg.chat?.id) continue;
        const chatId = msg.chat.id;
        const chatIdStr = String(chatId);
        const textBody = String(msg.text || msg.caption || "").trim();

        // --- CANDADO DE SEGURIDAD TELEGRAM: solo el Señor Carlos puede usar este bot ---
        const authorizedId = envOwnerChatId || (cloudState.telegramChatId ? String(cloudState.telegramChatId) : "");
        const linkMatch = textBody.match(/^\/vincular\s+(\S+)/i);
        if (linkMatch) {
          if (LILA_SECRET_KEY && linkMatch[1].trim() === LILA_SECRET_KEY) {
            cloudState.telegramChatId = chatId;
            saveCloudState(true);
            await sendTelegramMessage(chatId, "🔐 Canal de Telegram vinculado y protegido exclusivamente para el Señor Carlos.");
          } else {
            await sendTelegramMessage(chatId, "🔒 Clave incorrecta. Acceso denegado.");
          }
          continue;
        }
        if (authorizedId && chatIdStr !== authorizedId) {
          console.warn(`[LILA Telegram] 🚫 Intento de acceso no autorizado bloqueado (chatId=${chatIdStr}).`);
          await sendTelegramMessage(chatId, "🔒 Acceso restringido. Este asistente es privado.");
          continue;
        }
        if (!authorizedId) {
          // Primer arranque sin dueño registrado: vincular solo una vez o exigir /vincular si hay clave
          cloudState.telegramChatId = chatId;
          saveCloudState(true);
        }

        // Indicar "escribiendo..." inmediatamente en Telegram al recibir mensaje autorizado
        sendTelegramChatAction(chatId, "typing").catch(() => {});

        let promptText = textBody;
        let inlineMedia = null;

        // Soporte de notas de voz en Telegram (Groq Whisper)
        const voiceObj = msg.voice || msg.audio;
        if (voiceObj?.file_id) {
          const buf = await downloadTelegramFileBuffer(voiceObj.file_id);
          const transcript = await transcribeRawAudioBuffer(buf, voiceObj.mime_type || "audio/ogg");
          if (!transcript) {
            await sendTelegramMessage(chatId, "🤖 LILA: No logré transcribir esa nota de voz, Señor Carlos. ¿Puede repetirla?");
            continue;
          }
          promptText = transcript;
        }

        // Soporte de fotos en Telegram (Gemini Vision)
        if (Array.isArray(msg.photo) && msg.photo.length > 0) {
          const bestPhoto = msg.photo[msg.photo.length - 1];
          const imgBuf = await downloadTelegramFileBuffer(bestPhoto.file_id);
          if (imgBuf && imgBuf.length <= 4 * 1024 * 1024) {
            inlineMedia = { mimeType: "image/jpeg", data: imgBuf.toString("base64") };
            if (!promptText) promptText = "Analiza esta imagen y dime qué información relevante contiene.";
          }
        }

        if (!promptText && !inlineMedia) continue;

        const rawText = promptText.replace(/^\/start\s*/i, "").replace(/^lila[,:\s]*/i, "").trim() || "Hola Lila";
        const sendInterm = async (partial) => {
          if (partial && partial.trim()) await sendTelegramMessage(chatId, `🤖 LILA: ${partial.trim()}`);
        };
        const reply = await askLilaCloudAI(rawText, `tg_${chatId}`, true, sendInterm, inlineMedia);
        if (reply && reply.trim()) {
          await sendTelegramMessage(chatId, `🤖 LILA: ${reply.trim()}`);
        }
      }
    }
  } catch (_) {}
  setTimeout(pollTelegramUpdates, 2000);
}

function startTelegramBot() {
  if (!TELEGRAM_BOT_TOKEN) return;
  console.log("[LILA] ✈️ Bot de Telegram 24/7 activo.");
  pollTelegramUpdates();
}

// Portapapeles Universal (Celular/App -> Portátil Windows en <200ms vía SSE: soporta texto e imágenes)
app.post("/api/v1/clipboard", (req, res) => {
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const key = String(req.headers["x-lila-key"] || bearer || req.query?.key || "").trim();
  if (LILA_SECRET_KEY && key !== LILA_SECRET_KEY) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  const text = String(req.body?.text || "").trim();
  const imageBase64 = String(req.body?.imageBase64 || "").trim();
  const mimeType = String(req.body?.mimeType || "image/jpeg").trim();
  if (!text && !imageBase64) return res.status(400).json({ ok: false, error: "Falta 'text' o 'imageBase64'." });
  const delivered = pushClipboardToDeskSse(
    { text, imageBase64, mimeType, source: String(req.body?.source || "mobile_app") },
    String(req.body?.source || "mobile_app")
  );
  if (!delivered) {
    return res.status(503).json({ ok: false, error: "LILA Desk no está conectado en línea." });
  }
  return res.json({
    ok: true,
    message: imageBase64 ? "Imagen copiada al portapapeles del portátil." : "Copiado al portapapeles del portátil.",
  });
});

// Registrar rutas unificadas del Bloque 4 (/api/memories, /api/busy-mode, /api/finances, /api/diagnose)
registerUnifiedApiRoutes(app, {
  secretKey: LILA_SECRET_KEY,
  getMongo: () => ({ connected: isMongoConnected, db: mongoDb }),
  getCloudState: () => cloudState,
  saveCloudState,
  executeCloudToolCall,
});

// Registrar API Móvil Oficial v1 (/api/v1/*) y servir LILA Mobile PWA en /app (Bloque 5)
registerMobileApiV1Routes(app, {
  secretKey: LILA_SECRET_KEY,
  getGroqApiKey: () => GROQ_API_KEY,
  getGeminiApiKey: () => GEMINI_API_KEY,
  getMongo: () => ({ connected: isMongoConnected, db: mongoDb }),
  getCloudState: () => cloudState,
  saveCloudState,
  pushNotificationToDeskSse,
  generateMorningBriefing,
  getOwnerNotificationJid,
  safeSendMessage,
  sendTelegramMessage,
  getClassesForDay,
  getWeekdayNameColombia,
  pushMobileInboxAlert,
  getSchedules: () => schedules,
  getChatHistoryMap: () => chatHistoryByJid,
  getDeskStatusInfo,
  getSystemStatus: () => {
    const mem = getMemoryAndUptimeSummary();
    return {
      whatsappStatus: connectionStatus,
      connectedNumber,
      ramMb: mem.rssMb,
      uptimeStr: mem.uptimeStr,
    };
  },
  getColombiaNowParts,
  askLilaCloudAI,
  executeCloudToolCall,
  dispatchDeskCommandAndWait,
  ensureBusyModeFresh,
});

const PUBLIC_PWA_DIR = path.join(__dirname, "public");
if (fs.existsSync(PUBLIC_PWA_DIR)) {
  app.use("/app", express.static(PUBLIC_PWA_DIR, { maxAge: "5m" }));
  app.get("/app", (req, res) => res.redirect(301, "/app/"));
}

app.listen(PORT, async () => {
  console.log(`[LILA] 🚀 Servidor activo en puerto ${PORT}`);
  if (MongoClient) {
    try {
      await initMongo();
      await loadStateFromMongo();
      await restoreAuthFromMongo();
      await runSelfDiagnosticAndRepair(true);
    } catch (e) {
      console.error("[LILA] Error en inicialización de MongoDB:", e.message);
    }
  }
  startWhatsApp().catch((err) => {
    console.error("Error iniciando WhatsApp:", err.message);
    scheduleWhatsAppReconnect(5000, "initial_boot_error");
  });
  startTelegramBot();
});
