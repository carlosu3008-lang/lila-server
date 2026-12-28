/**
 * API Móvil Oficial v1 (/api/v1/*) para LILA Mobile PWA (Bloque 5) y APK Flutter (Bloque 6).
 * - Autenticación Bearer / x-lila-key con LILA_SECRET_KEY.
 * - Cero dependencias npm adicionales (usa fetch/FormData/Blob nativos de Node 20).
 * - Hilo conversacional propio ("mobile_app") compartiendo el 100 % del Cerebro Único MongoDB.
 */

const MOBILE_JID = "mobile_app";

function extractBearerOrKey(req) {
  const auth = String(req.headers["authorization"] || "").trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "").trim();
  }
  return String(req.headers["x-lila-key"] || req.query?.key || "").trim();
}

async function transcribeBase64Audio({ audioBase64, mimeType, groqApiKey, geminiApiKey }) {
  const cleanB64 = String(audioBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!cleanB64) throw new Error("Audio vacío.");
  const audioBuffer = Buffer.from(cleanB64, "base64");
  if (audioBuffer.length < 200) throw new Error("Audio demasiado corto.");
  if (audioBuffer.length > 4 * 1024 * 1024) throw new Error("Audio demasiado grande (máx. 4 MB).");

  const safeMime = String(mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
  const ext = safeMime.includes("mp4") || safeMime.includes("m4a")
    ? "m4a"
    : safeMime.includes("ogg")
    ? "ogg"
    : safeMime.includes("wav")
    ? "wav"
    : "webm";

  // 1. Groq Whisper (ultrarrápido)
  if (groqApiKey && typeof FormData !== "undefined" && typeof Blob !== "undefined") {
    try {
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: safeMime }), `mobile_voice.${ext}`);
      form.append("model", "whisper-large-v3-turbo");
      form.append("language", "es");
      form.append("response_format", "json");

      const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqApiKey}` },
        body: form,
      });
      if (res.ok) {
        const data = await res.json();
        const text = String(data?.text || "").trim();
        if (text) return { text, provider: "groq-whisper" };
      }
    } catch (_) {}
  }

  // 2. Respaldo Gemini 2.5 Flash multimodal
  if (geminiApiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
      geminiApiKey
    )}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: safeMime, data: cleanB64 } },
              {
                text: "Transcribe exactamente lo que se dice en este audio en español. Devuelve ÚNICAMENTE el texto transcrito, sin comillas ni explicaciones.",
              },
            ],
          },
        ],
        generationConfig: { temperature: 0.1, maxOutputTokens: 300 },
      }),
    });
    if (res.ok) {
      const data = await res.json();
      const text = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || "")
        .join(" ")
        .trim();
      if (text) return { text, provider: "gemini-2.5-flash" };
    }
  }

  throw new Error("No se pudo transcribir el audio. Verifique su conexión o intente hablar más cerca del micrófono.");
}

function registerMobileApiV1Routes(app, deps) {
  const {
    secretKey,
    getGroqApiKey,
    getGeminiApiKey,
    getMongo,
    getCloudState,
    getSchedules,
    getChatHistoryMap,
    getDeskStatusInfo,
    getSystemStatus,
    getColombiaNowParts,
    askLilaCloudAI,
    executeCloudToolCall,
    dispatchDeskCommandAndWait,
    ensureBusyModeFresh,
  } = deps;

  function checkAuth(req, res) {
    const key = extractBearerOrKey(req);
    if (secretKey && key !== secretKey) {
      res.status(401).json({ ok: false, error: "Clave de acceso inválida o ausente." });
      return false;
    }
    return true;
  }

  // CORS ligero solo para /api/v1/* (preparado también para Flutter Web / pruebas locales)
  app.use("/api/v1", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-lila-key");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });

  // 1. Verificación de clave (Login único en PWA / Flutter)
  app.post("/api/v1/auth/verify", (req, res) => {
    if (!checkAuth(req, res)) return;
    return res.json({ ok: true, message: "Acceso concedido, Señor Carlos." });
  });

  // 2. Dashboard unificado en 1 sola petición (cuida ancho de banda de Render)
  app.get("/api/v1/dashboard", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      if (typeof ensureBusyModeFresh === "function") ensureBusyModeFresh();
      const st = getCloudState() || {};
      const sys = getSystemStatus();
      const desk = getDeskStatusInfo();
      const { dateStr, timeStr, readable } = getColombiaNowParts();

      // Modo No Molestar (usa untilTimestamp real)
      const bm = st.busyMode || {};
      const untilMs = Number(bm.untilTimestamp || 0);
      let minutesRemaining = null;
      if (bm.active && untilMs > 0) {
        const diffMs = untilMs - Date.now();
        minutesRemaining = diffMs > 0 ? Math.ceil(diffMs / 60000) : 0;
      }

      // Agenda pendiente (marcando explícitamente las tareas vencidas)
      const rawTasks = Array.isArray(st.agendaTasks) ? st.agendaTasks : [];
      const agenda = rawTasks
        .filter((t) => t && !t.completed)
        .sort((a, b) => String(a.dueDate || "").localeCompare(String(b.dueDate || "")))
        .slice(0, 20)
        .map((t) => ({
          id: t.id,
          title: t.title,
          dueDate: t.dueDate,
          dueTime: t.dueTime || "07:00",
          notes: t.notes || "",
          overdue: Boolean(t.dueDate && String(t.dueDate) < dateStr),
        }));

      // Rutinas activas
      const allScheds = Array.isArray(getSchedules()) ? getSchedules() : [];
      const routines = allScheds
        .filter((s) => s && s.active && !s.parentEventId)
        .slice(0, 20)
        .map((s) => ({
          id: s.id,
          contactName: s.contactName || s.target,
          target: s.target,
          time: s.time,
          specificDate: s.specificDate || null,
          recurring: Boolean(s.recurring),
          message: s.message,
          pauseUntil: s.pauseUntil || null,
        }));

      // Finanzas del mes actual (reconoce 'ingreso' e 'income' sin truncar totales)
      const monthPrefix = String(dateStr || "").slice(0, 7); // YYYY-MM
      let finances = { month: monthPrefix, income: 0, expense: 0, balance: 0, count: 0, recent: [] };
      const { connected, db } = getMongo();
      if (connected && db) {
        try {
          const docs = await db
            .collection("finances")
            .find({ dateStr: { $regex: `^${monthPrefix}` } })
            .sort({ timestamp: -1, _id: -1 })
            .limit(250)
            .toArray();
          let income = 0;
          let expense = 0;
          for (const d of docs) {
            const val = Number(d.numericAmount || d.amount || 0);
            const isIncome = /^(ingreso|income|recibido|abono|entrada)$/i.test(String(d.type || "").trim());
            if (isIncome) income += val;
            else expense += val;
          }
          finances = {
            month: monthPrefix,
            income,
            expense,
            balance: income - expense,
            count: docs.length,
            recent: docs.slice(0, 8).map((d) => {
              const isIncome = /^(ingreso|income|recibido|abono|entrada)$/i.test(String(d.type || "").trim());
              return {
                id: String(d._id || ""),
                type: isIncome ? "income" : "expense",
                amount: Number(d.numericAmount || d.amount || 0),
                description: d.description || d.merchant || "Movimiento",
                dateStr: d.dateStr || "",
              };
            }),
          };
        } catch (_) {}
      }

      // Últimos correos relevantes en caché (0 cuota extra a Google) con detección de código OTP
      const rawEmails = Array.isArray(st.recentFetchedEmails) ? st.recentFetchedEmails : [];
      const emails = rawEmails.slice(0, 6).map((em) => {
        const subj = String(em.subject || "(sin asunto)");
        const snip = String(em.snippet || "");
        const combined = `${subj} ${snip}`;
        const isOtpCtx = /\b(c[oó]digo|otp|verificaci[oó]n|token|clave\s+din[aá]mica|pin|verification|code|seguridad)\b/i.test(combined);
        const otpMatch = isOtpCtx ? combined.match(/\b(\d{4,8})\b/) : null;
        return {
          id: String(em.id || ""),
          account: String(em.account || "Personal"),
          from: String(em.from || "").split("<")[0].replace(/["']/g, "").trim() || String(em.from || ""),
          subject: subj,
          snippet: snip.slice(0, 120),
          otpCode: otpMatch ? otpMatch[1] : null,
        };
      });

      // Notas rápidas 24/7 (Segundo Cerebro)
      const rawNotes = Array.isArray(st.quickNotes) ? st.quickNotes : [];
      const notes = rawNotes.slice(0, 15).map((n) => ({
        id: String(n.id || ""),
        text: String(n.text || ""),
        category: String(n.category || "General"),
        createdAt: String(n.createdAt || ""),
      }));

      const bmInbox = Array.isArray(bm.inbox)
        ? bm.inbox.slice(-10).map((it) => ({
            from: String(it.from || "Contacto"),
            text: String(it.text || ""),
            vip: Boolean(it.vip),
          }))
        : [];

      // Horario universitario + alarmas pendientes + lugares inteligentes
      const universitySchedule = Array.isArray(st.universitySchedule) ? st.universitySchedule : [];
      const pendingAndroidAlarms = Array.isArray(st.pendingAndroidAlarms) ? st.pendingAndroidAlarms : [];
      const savedPlaces = Array.isArray(st.savedPlaces) ? st.savedPlaces : [];
      const deviceStatus = st.deviceStatus || {};

      return res.json({
        ok: true,
        serverTime: { dateStr, timeStr, readable },
        system: {
          whatsappStatus: sys.whatsappStatus,
          connectedNumber: sys.connectedNumber || "",
          mongoConnected: Boolean(connected),
          ramMb: sys.ramMb,
          ramLimitMb: 512,
          uptimeStr: sys.uptimeStr,
          gmailPersonal: Boolean(st.gmailOAuth?.Personal),
          gmailUni: Boolean(st.gmailOAuth?.Uniguajira),
        },
        desk,
        busyMode: {
          active: Boolean(bm.active),
          reason: bm.reason || "",
          until: untilMs > 0 ? new Date(untilMs).toISOString() : null,
          minutesRemaining,
          handledCount: Number(bm.handledCount || 0),
          inbox: bmInbox,
        },
        agenda,
        routines,
        finances,
        emails,
        notes,
        universitySchedule,
        pendingAndroidAlarms,
        savedPlaces,
        deviceStatus,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 3. Historial del chat móvil (hilo limpio propio)
  app.get("/api/v1/chat/history", (req, res) => {
    if (!checkAuth(req, res)) return;
    const map = getChatHistoryMap();
    const raw = (map && map.get(MOBILE_JID)) || [];
    const messages = raw.slice(-20).map((m) => ({
      role: m.role === "model" || m.role === "assistant" ? "assistant" : "user",
      text: String(m.text || m.content || "").trim(),
    })).filter((m) => m.text);
    return res.json({ ok: true, messages });
  });

  app.delete("/api/v1/chat/history", async (req, res) => {
    if (!checkAuth(req, res)) return;
    const map = getChatHistoryMap();
    if (map) map.delete(MOBILE_JID);
    const { connected, db } = getMongo();
    if (connected && db) {
      try {
        await db.collection("chat_history_cache").deleteOne({ jid: MOBILE_JID });
      } catch (_) {}
    }
    return res.json({ ok: true, cleared: true });
  });

  // 4. Chat texto + imagen opcional con el cerebro real de LILA Cloud
  app.post("/api/v1/chat", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const message = String(req.body?.message || "").trim();
      const imageBase64 = String(req.body?.imageBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
      const imageMime = String(req.body?.imageMime || "image/jpeg").split(";")[0].trim();

      if (!message && !imageBase64) {
        return res.status(400).json({ ok: false, error: "Envíe un mensaje o una imagen." });
      }
      if (imageBase64 && imageBase64.length > 4.2 * 1024 * 1024) {
        return res.status(400).json({ ok: false, error: "Imagen demasiado grande (máx. 3 MB)." });
      }

      const inlineMedia = imageBase64
        ? { mimeType: imageMime || "image/jpeg", data: imageBase64 }
        : null;
      const finalPrompt = message || "Analiza esta imagen y dime qué información relevante contiene.";
      const reply = await askLilaCloudAI(finalPrompt, MOBILE_JID, true, null, inlineMedia);

      return res.json({
        ok: true,
        reply: String(reply || "Listo, Señor Carlos.").trim(),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 5. Chat por voz (Groq Whisper + Cerebro LILA)
  app.post("/api/v1/voice", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const audioBase64 = req.body?.audioBase64 || "";
      const mimeType = req.body?.mimeType || "audio/webm";
      const { text: transcript, provider } = await transcribeBase64Audio({
        audioBase64,
        mimeType,
        groqApiKey: getGroqApiKey(),
        geminiApiKey: getGeminiApiKey(),
      });
      const reply = await askLilaCloudAI(transcript, MOBILE_JID, true, null, null);
      return res.json({
        ok: true,
        transcript,
        sttProvider: provider,
        reply: String(reply || "Listo, Señor Carlos.").trim(),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 6. Acciones rápidas directas (1 toque, 0 tokens de IA)
  app.post("/api/v1/actions/busy-mode", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const active = Boolean(req.body?.active);
      const reason = String(req.body?.reason || "en modo no molestar").trim();
      const durationMinutes = Number(req.body?.durationMinutes || 0);
      const message = await executeCloudToolCall("set_busy_mode", { active, reason, durationMinutes });
      return res.json({ ok: true, active, reason, durationMinutes, message });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/actions/agenda", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const action = String(req.body?.action || "complete").trim().toLowerCase();
      if (action === "create" || action === "add") {
        const title = String(req.body?.title || "").trim();
        const dueDate = String(req.body?.dueDate || "").trim();
        const dueTime = String(req.body?.dueTime || "07:00").trim();
        const notes = String(req.body?.notes || "").trim();
        if (!title || !dueDate) {
          return res.status(400).json({ ok: false, error: "Se requieren 'title' y 'dueDate' (YYYY-MM-DD)." });
        }
        const message = await executeCloudToolCall("add_agenda_event", { title, dueDate, dueTime, notes });
        return res.json({ ok: true, message });
      }
      const taskQuery = String(req.body?.taskQuery || req.body?.id || req.body?.title || "").trim();
      if (!taskQuery) {
        return res.status(400).json({ ok: false, error: "Se requiere 'taskQuery' o 'id'." });
      }
      const message = await executeCloudToolCall("update_or_complete_agenda_task", { taskQuery, action });
      return res.json({ ok: true, message });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/actions/routine", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const message = await executeCloudToolCall("pause_or_cancel_routine", {
        routineId: req.body?.routineId || "",
        target: req.body?.target || "",
        messageKeyword: req.body?.messageKeyword || "",
        deduplicateOnly: Boolean(req.body?.deduplicateOnly),
        skipTodayOnly: Boolean(req.body?.skipTodayOnly),
        pauseUntil: req.body?.pauseUntil || "",
      });
      return res.json({ ok: true, message });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/actions/laptop", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const action = String(req.body?.action || "").trim().toLowerCase();
      const confirmed = Boolean(req.body?.confirmed);
      const actionMap = {
        lock: { command: "bloquea el equipo", power: false },
        screenshot: { command: "toma una captura de pantalla", power: false },
        play_pause: { command: "pausa o reanuda la música", power: false },
        pause_music: { command: "pausa la música", power: false },
        resume_music: { command: "reanuda la música", power: false },
        next_track: { command: "siguiente canción", power: false },
        prev_track: { command: "canción anterior", power: false },
        vol_up: { command: "__vol_up", power: false },
        vol_down: { command: "__vol_down", power: false },
        mute: { command: "__vol_mute", power: false },
        battery: { command: "__battery_status", power: false },
        shutdown: { command: "apaga el equipo", power: true },
        restart: { command: "reinicia el equipo", power: true },
        sleep: { command: "suspende el equipo", power: true },
      };
      let entry = actionMap[action];
      if (action === "set_volume") {
        const rawLvl = req.body?.level !== undefined ? req.body.level : req.body?.value;
        const lvl = Math.max(0, Math.min(100, Math.round(Number(rawLvl))));
        if (rawLvl === undefined || rawLvl === null || Number.isNaN(lvl)) {
          return res.status(400).json({ ok: false, error: "Nivel de volumen inválido (0-100)." });
        }
        entry = { command: `__vol_set:${lvl}`, power: false };
      }
      if (!entry) {
        return res.status(400).json({ ok: false, error: "Acción de portátil no soportada." });
      }
      if (entry.power && !confirmed) {
        return res.status(400).json({
          ok: false,
          requiresConfirmation: true,
          error: "Las acciones de energía requieren confirmación explícita (confirmed: true).",
        });
      }
      if (typeof dispatchDeskCommandAndWait === "function") {
        const out = await dispatchDeskCommandAndWait({
          command: entry.command,
          confirmed: entry.power ? true : false,
          source: "mobile_app",
          waitMs: 8500,
        });
        if (!out.ok) return res.status(400).json(out);
        return res.json({
          ok: true,
          action,
          result: out.result || out.message,
          message: out.message,
          ...(out.imageBase64 ? { imageBase64: out.imageBase64 } : {}),
        });
      }
      const message = await executeCloudToolCall("execute_on_laptop", {
        command: entry.command,
        confirmed: entry.power ? true : false,
      });
      return res.json({ ok: true, action, result: message, message });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/actions/finance", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const amount = Number(req.body?.amount || 0);
      const description = String(req.body?.description || "").trim();
      const rawType = String(req.body?.type || "expense").trim().toLowerCase();
      const isIncome = rawType === "income" || rawType === "ingreso";
      if (!amount || amount <= 0 || !description) {
        return res.status(400).json({ ok: false, error: "Indique un monto válido y una descripción." });
      }
      const message = await executeCloudToolCall("record_finance_transaction", {
        amount,
        description,
        type: isIncome ? "ingreso" : "gasto",
      });
      return res.json({ ok: true, amount, description, type: isIncome ? "income" : "expense", message });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Borrar movimiento financiero en 1 toque desde la App Móvil
  app.delete("/api/v1/actions/finance/:id", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const idStr = String(req.params?.id || "").trim();
      if (!idStr) return res.status(400).json({ ok: false, error: "ID de movimiento inválido." });
      const { connected, db } = getMongo();
      if (!connected || !db) {
        return res.status(503).json({ ok: false, error: "MongoDB no conectado." });
      }
      const { ObjectId } = require("mongodb");
      if (!ObjectId.isValid(idStr)) {
        return res.status(400).json({ ok: false, error: "Formato de ID inválido." });
      }
      const delRes = await db.collection("finances").deleteOne({ _id: new ObjectId(idStr) });
      if (!delRes.deletedCount) {
        return res.status(404).json({ ok: false, error: "Movimiento no encontrado." });
      }
      return res.json({ ok: true, deletedId: idStr, message: "Movimiento eliminado." });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Notas rápidas 24/7 (Segundo Cerebro)
  app.post("/api/v1/notes", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const text = String(req.body?.text || "").trim().slice(0, 500);
      const category = String(req.body?.category || "General").trim().slice(0, 40) || "General";
      if (!text) return res.status(400).json({ ok: false, error: "Escriba una nota antes de guardar." });
      const st = getCloudState();
      if (!Array.isArray(st.quickNotes)) st.quickNotes = [];
      const { dateStr, timeStr } = getColombiaNowParts();
      const note = {
        id: "note_" + Date.now().toString(36),
        text,
        category,
        createdAt: `${dateStr} ${timeStr}`,
      };
      st.quickNotes.unshift(note);
      if (st.quickNotes.length > 50) st.quickNotes.length = 50;
      if (typeof deps.saveCloudState === "function") deps.saveCloudState();
      return res.json({ ok: true, note });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/v1/notes/:id", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const idStr = String(req.params?.id || "").trim();
      const st = getCloudState();
      if (!Array.isArray(st.quickNotes)) st.quickNotes = [];
      const before = st.quickNotes.length;
      st.quickNotes = st.quickNotes.filter((n) => String(n.id) !== idStr);
      if (st.quickNotes.length !== before && typeof deps.saveCloudState === "function") {
        deps.saveCloudState();
      }
      return res.json({ ok: true, deletedId: idStr });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/actions/diagnose", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const applyFix = Boolean(req.body?.applyFix);
      const report = await executeCloudToolCall("diagnose_and_repair_system", { applyFix });
      return res.json({ ok: true, applyFix, report });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 7. Reemplazo nativo de Pushbullet: recibe notificaciones desde LILA.apk (NotificationListenerService)
  app.post("/api/v1/notifications", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const appName = String(req.body?.app || req.body?.packageName || "Android").trim().slice(0, 60);
      const pkg = String(req.body?.packageName || "").trim().toLowerCase();
      const title = String(req.body?.title || "").trim().slice(0, 120);
      const text = String(req.body?.text || "").trim().slice(0, 400);
      if (!title && !text) return res.status(400).json({ ok: false, error: "Notificación vacía." });

      const combined = `${appName} ${pkg} ${title} ${text}`.toLowerCase();
      let financeLogged = false;

      // Auto-registro financiero instantáneo desde alertas de Nequi, Bancolombia, Daviplata o Nu
      const isBankNotif = /\b(nequi|bancolombia|daviplata|davivienda|nu\b|bbva|bancodebogota)\b/i.test(combined);
      const isPhoneCall = Boolean(req.body?.isCall) || /\b(dialer|incallui|telecom|llamada entrante)\b/i.test(combined);
      if (isBankNotif) {
        const { parseColombianAmount } = require("../services/ai_helpers");
        const moneyMatch = `${title} ${text}`.match(/(?:\$|cop\s*)([\d.,]+(?:\s*(?:mil|k))?)/i);
        const parsedAmt = moneyMatch ? parseColombianAmount(moneyMatch[1]) : 0;
        if (parsedAmt >= 500) {
          const isIncome = /\b(recibiste|te\s+envi[oó]|te\s+transfirieron|abono|consignaci[oó]n|ingreso)\b/i.test(combined);
          await executeCloudToolCall("record_finance_transaction", {
            amount: parsedAmt,
            description: `${appName}: ${title || text}`.slice(0, 100),
            type: isIncome ? "ingreso" : "gasto",
          });
          financeLogged = true;
        }
      }

      // Reenviar en tiempo real a LILA Desk vía SSE (reemplaza a Pushbullet)
      if (typeof deps.pushNotificationToDeskSse === "function") {
        deps.pushNotificationToDeskSse({
          app: isPhoneCall ? "Teléfono" : appName,
          packageName: pkg,
          title: isPhoneCall ? `📞 LLAMADA ENTRANTE: ${title}` : title,
          text,
          priority: isPhoneCall ? 10 : isBankNotif ? 7 : 6,
        });
      }
      return res.json({ ok: true, financeLogged });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 8. Auto-actualizador OTA de LILA.apk (versión más reciente + enlace directo sin .zip)
  app.get("/api/v1/app/latest", (req, res) => {
    if (!checkAuth(req, res)) return;
    const st = getCloudState() || {};
    const latest = st.latestApk || {};
    const version = String(process.env.LILA_APK_VERSION || latest.version || "1.7.0").trim();
    const build = Number(process.env.LILA_APK_BUILD || latest.build || 9);
    const downloadUrl = String(
      process.env.LILA_APK_URL ||
        latest.downloadUrl ||
        "https://github.com/carlosu3008-lang/lila-mobile/releases/latest/download/LILA.apk"
    ).trim();
    return res.json({ ok: true, version, build, downloadUrl });
  });

  // 9. Estado real de alarma Android + Detector de despertar real (ACTION_USER_PRESENT) + Horario U
  app.post("/api/v1/device/status", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const st = getCloudState();
      const nextAlarmMs = Number(req.body?.nextAlarmMs || 0);
      const nextAlarmReadable = String(req.body?.nextAlarmReadable || "").trim().slice(0, 80);
      st.deviceStatus = {
        ...(st.deviceStatus || {}),
        nextAlarmMs,
        nextAlarmReadable,
        updatedAt: new Date().toISOString(),
      };
      if (typeof deps.saveCloudState === "function") deps.saveCloudState();
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/device/wake", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const st = getCloudState();
      const { dateStr: todayStr, timeStr } = getColombiaNowParts();
      // Ventana real de despertar: >= 04:45 y <= 13:00 hora de Colombia (ignora chequeos de 2:00 a. m.)
      if (timeStr < "04:45" || timeStr > "13:00") {
        return res.json({ ok: true, triggered: false, reason: "outside_wake_window" });
      }
      if (st.lastMorningBriefingDate === todayStr) {
        return res.json({ ok: true, triggered: false, reason: "already_sent_today" });
      }
      // Si estaba en Modo Dormir, desactivarlo limpiamente al despertar de verdad
      if (st.busyMode?.active && /\b(dorm|descans|acost)\w*/i.test(String(st.busyMode.reason || ""))) {
        await executeCloudToolCall("set_busy_mode", { active: false }).catch(() => {});
      }
      let briefing = "";
      if (typeof deps.generateMorningBriefing === "function") {
        briefing = await deps.generateMorningBriefing();
        st.lastMorningBriefingDate = todayStr;
        if (typeof deps.saveCloudState === "function") deps.saveCloudState();
        const jid = typeof deps.getOwnerNotificationJid === "function" ? deps.getOwnerNotificationJid() : null;
        if (jid && typeof deps.safeSendMessage === "function") {
          await deps.safeSendMessage(jid, { text: briefing }).catch(() => {});
        }
        if (st.telegramChatId && typeof deps.sendTelegramMessage === "function") {
          await deps.sendTelegramMessage(st.telegramChatId, briefing).catch(() => {});
        }
      }
      return res.json({ ok: true, triggered: true, briefing });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/v1/alarms/consume", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const st = getCloudState();
      const list = Array.isArray(st.pendingAndroidAlarms) ? [...st.pendingAndroidAlarms] : [];
      if (list.length > 0) {
        st.pendingAndroidAlarms = [];
        if (typeof deps.saveCloudState === "function") deps.saveCloudState();
      }
      return res.json({ ok: true, alarms: list });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/v1/schedule/:id", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const idStr = String(req.params?.id || "").trim();
      const st = getCloudState();
      if (!Array.isArray(st.universitySchedule)) st.universitySchedule = [];
      const before = st.universitySchedule.length;
      st.universitySchedule = st.universitySchedule.filter((c) => String(c.id) !== idStr);
      if (st.universitySchedule.length !== before && typeof deps.saveCloudState === "function") {
        deps.saveCloudState();
      }
      return res.json({ ok: true, deletedId: idStr });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 10. Lugares Inteligentes (Geocercas + Wi-Fi + Audífonos Bluetooth + Recordatorios por lugar)
  app.get("/api/v1/places", (req, res) => {
    if (!checkAuth(req, res)) return;
    const st = getCloudState();
    return res.json({ ok: true, places: Array.isArray(st.savedPlaces) ? st.savedPlaces : [] });
  });

  app.post("/api/v1/places", (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const name = String(req.body?.name || "").trim().slice(0, 60);
      const category = String(req.body?.category || "otro").trim().toLowerCase().slice(0, 24);
      const lat = Number(req.body?.lat || 0);
      const lng = Number(req.body?.lng || 0);
      const radiusMeters = Math.max(60, Math.min(1000, Number(req.body?.radiusMeters || 140)));
      const wifiSsid = String(req.body?.wifiSsid || "").trim().slice(0, 64);
      if (!name) return res.status(400).json({ ok: false, error: "Indique un nombre para el lugar." });
      const st = getCloudState();
      if (!Array.isArray(st.savedPlaces)) st.savedPlaces = [];
      const existing = st.savedPlaces.find((p) => String(p.name).toLowerCase() === name.toLowerCase());
      const placeObj = {
        id: existing ? existing.id : "plc_" + Date.now().toString(36),
        name,
        category,
        lat,
        lng,
        radiusMeters,
        wifiSsid,
        updatedAt: new Date().toISOString(),
      };
      if (existing) {
        Object.assign(existing, placeObj);
      } else {
        st.savedPlaces.push(placeObj);
      }
      if (typeof deps.saveCloudState === "function") deps.saveCloudState(true);
      return res.json({ ok: true, place: placeObj, places: st.savedPlaces });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/v1/places/:id", (req, res) => {
    if (!checkAuth(req, res)) return;
    const idStr = String(req.params?.id || "").trim();
    const st = getCloudState();
    if (!Array.isArray(st.savedPlaces)) st.savedPlaces = [];
    st.savedPlaces = st.savedPlaces.filter((p) => String(p.id) !== idStr);
    if (typeof deps.saveCloudState === "function") deps.saveCloudState(true);
    return res.json({ ok: true, deletedId: idStr });
  });

  app.post("/api/v1/places/event", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const placeName = String(req.body?.placeName || "").trim();
      const category = String(req.body?.category || "otro").trim().toLowerCase();
      const eventType = String(req.body?.event || "enter").trim().toLowerCase();
      const btOn = Boolean(req.body?.bluetoothAudioOn);
      if (!placeName) return res.status(400).json({ ok: false, error: "Falta placeName." });

      const st = getCloudState();
      if (eventType === "enter") {
        st.currentLocation = {
          ...(st.currentLocation || {}),
          placeName,
          category,
          updatedAt: new Date().toISOString(),
        };
      }

      // Buscar recordatorios por lugar ("al llegar a...")
      const normP = placeName.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const allRems = Array.isArray(st.contextReminders) ? st.contextReminders : [];
      const matchedRems =
        eventType === "enter"
          ? allRems.filter((r) => {
              if (r.trigger !== "on_arrive_place") return false;
              const rp = String(r.placeName || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
              return rp && (normP.includes(rp) || rp.includes(normP));
            })
          : [];
      if (matchedRems.length > 0) {
        const matchedIds = new Set(matchedRems.map((r) => r.id));
        st.contextReminders = allRems.filter((r) => !matchedIds.has(r.id));
      }
      if (typeof deps.saveCloudState === "function") deps.saveCloudState();

      let notifTitle = `📍 ${placeName}`;
      let notifBody = "";
      let speakText = "";
      let actionPreset = "";

      if (eventType === "enter" && category === "gym") {
        notifTitle = "🏋️ Llegó al Gym, Señor Carlos";
        notifBody = "¿Activo Modo No Molestar por 90 minutos?";
        actionPreset = "gym_dnd";
      } else if (eventType === "enter" && category === "university") {
        const todayDay = typeof deps.getWeekdayNameColombia === "function" ? deps.getWeekdayNameColombia(0) : "";
        const classes = typeof deps.getClassesForDay === "function" ? deps.getClassesForDay(todayDay) : [];
        notifTitle = "🎓 Llegó a la Universidad";
        if (classes.length > 0) {
          const summary = classes
            .slice(0, 3)
            .map((c) => `${c.subject} a las ${c.startTime}${c.room ? ` en ${c.room}` : ""}`)
            .join("; ");
          notifBody = `Clases hoy: ${summary}.`;
          if (btOn) speakText = `Llegó a la Universidad, Señor Carlos. Hoy tiene ${summary}.`;
        } else {
          notifBody = "Sin clases registradas para hoy en su horario.";
        }
      }

      if (matchedRems.length > 0) {
        const remTxt = matchedRems.map((r) => r.text).join("; ");
        notifBody = notifBody ? `${notifBody} · Recordatorio: ${remTxt}` : `Recordatorio al llegar a ${placeName}: ${remTxt}`;
        if (btOn) speakText = speakText ? `${speakText} Además, me pidió recordarle: ${remTxt}.` : `Llegó a ${placeName}, Señor Carlos. Me pidió recordarle: ${remTxt}.`;
        if (!actionPreset) actionPreset = "place_reminder";
      }

      return res.json({ ok: true, notifTitle, notifBody, speakText, actionPreset });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 11. Bandeja de avisos proactivos para LILA Mobile (Briefings, Correos, Alertas U)
  app.get("/api/v1/mobile-alerts", (req, res) => {
    if (!checkAuth(req, res)) return;
    const st = getCloudState();
    const list = Array.isArray(st.mobileAlerts) ? [...st.mobileAlerts] : [];
    if (list.length > 0) {
      st.mobileAlerts = [];
      if (typeof deps.saveCloudState === "function") deps.saveCloudState();
    }
    return res.json({ ok: true, alerts: list });
  });

  app.post("/api/v1/app/release", (req, res) => {
    if (!checkAuth(req, res)) return;
    const st = getCloudState();
    st.latestApk = {
      version: String(req.body?.version || "1.2.0").trim(),
      build: Number(req.body?.build || 3),
      downloadUrl: String(req.body?.downloadUrl || "").trim(),
      updatedAt: new Date().toISOString(),
    };
    if (typeof deps.saveCloudState === "function") deps.saveCloudState();
    return res.json({ ok: true, latestApk: st.latestApk });
  });
}

module.exports = { registerMobileApiV1Routes, extractBearerOrKey };
