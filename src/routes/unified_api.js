/**
 * Rutas HTTP del Bloque 4:
 * - Cerebro Único MongoDB (Desk <-> Cloud): GET/POST/DELETE /api/memories
 * - Paridad de Control Cloud desde Desk (y futura App Móvil):
 *   POST /api/busy-mode, GET /api/finances, POST /api/diagnose
 */

const { LIMITS } = require("../config/constants");

function registerUnifiedApiRoutes(app, deps) {
  const {
    secretKey,
    getMongo,
    getCloudState,
    saveCloudState,
    executeCloudToolCall,
  } = deps;

  function checkAuth(req, res) {
    const key = String(req.headers["x-lila-key"] || req.query?.key || "").trim();
    if (secretKey && key !== secretKey) {
      res.status(401).json({ ok: false, error: "Unauthorized" });
      return false;
    }
    return true;
  }

  function ensureLocalMemMap() {
    const st = getCloudState();
    if (!st.unifiedMemories || typeof st.unifiedMemories !== "object") {
      st.unifiedMemories = {};
    }
    return st.unifiedMemories;
  }

  // --- 1. CEREBRO ÚNICO: MEMORIA DE LARGO PLAZO (MONGODB ATLAS + RESPALDO LOCAL) ---

  app.get("/api/memories", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const { connected, db } = getMongo();
      const localMap = ensureLocalMemMap();
      if (connected && db) {
        const docs = await db
          .collection("unified_memories")
          .find({})
          .sort({ updatedAt: -1 })
          .limit(LIMITS.MAX_UNIFIED_MEMORIES)
          .toArray();
        const merged = { ...localMap };
        for (const d of docs) {
          if (d?.key && d?.value) {
            merged[d.key] = { value: d.value, source: d.source || "cloud", updatedAt: d.updatedAt };
          }
        }
        return res.json({ ok: true, count: Object.keys(merged).length, memories: merged });
      }
      return res.json({ ok: true, count: Object.keys(localMap).length, memories: localMap });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/memories", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const key = String(req.body?.key || "").trim().toLowerCase().slice(0, 120);
      const value = String(req.body?.value || "").trim().slice(0, 1000);
      const source = String(req.body?.source || "desk").trim().toLowerCase();
      if (!key || !value) {
        return res.status(400).json({ ok: false, error: "Se requieren 'key' y 'value'." });
      }
      const now = new Date();
      const localMap = ensureLocalMemMap();
      localMap[key] = { value, source, updatedAt: now.toISOString() };
      saveCloudState();

      const { connected, db } = getMongo();
      if (connected && db) {
        await db.collection("unified_memories").updateOne(
          { key },
          { $set: { key, value, source, updatedAt: now } },
          { upsert: true }
        );
      }
      return res.json({ ok: true, key, value, source });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.delete("/api/memories", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const key = String(req.body?.key || req.query?.key || "").trim().toLowerCase();
      const clearAll = Boolean(req.body?.all || req.query?.all === "true");
      const localMap = ensureLocalMemMap();
      const { connected, db } = getMongo();

      if (clearAll) {
        for (const k of Object.keys(localMap)) delete localMap[k];
        saveCloudState(true);
        if (connected && db) {
          await db.collection("unified_memories").deleteMany({});
        }
        return res.json({ ok: true, deleted: "all" });
      }
      if (!key) return res.status(400).json({ ok: false, error: "Se requiere 'key' o 'all: true'." });

      let deleted = 0;
      for (const [k, v] of Object.entries(localMap)) {
        const valStr = String((v && typeof v === "object" ? v.value : v) || "").toLowerCase();
        if (k === key || k.includes(key) || valStr.includes(key)) {
          delete localMap[k];
          deleted++;
        }
      }
      saveCloudState(true);
      if (connected && db) {
        const safeRegex = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const r = await db.collection("unified_memories").deleteMany({
          $or: [
            { key: { $regex: safeRegex, $options: "i" } },
            { value: { $regex: safeRegex, $options: "i" } },
          ],
        });
        deleted = Math.max(deleted, r.deletedCount || 0);
      }
      return res.json({ ok: true, deleted });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --- 2. PARIDAD DE CONTROL CLOUD DESDE DESK ---

  app.post("/api/busy-mode", async (req, res) => {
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

  app.get("/api/finances", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const period = String(req.query?.period || "month").trim().toLowerCase();
      const summary = await executeCloudToolCall("get_finances_summary", { period });
      return res.json({ ok: true, period, summary });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/diagnose", async (req, res) => {
    if (!checkAuth(req, res)) return;
    try {
      const applyFix = Boolean(req.body?.applyFix);
      const report = await executeCloudToolCall("diagnose_and_repair_system", { applyFix });
      return res.json({ ok: true, applyFix, report });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}

module.exports = { registerUnifiedApiRoutes };
