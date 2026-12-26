(() => {
  const STORAGE_KEY = "lila_mobile_secret_key";
  const TTS_KEY = "lila_mobile_tts_enabled";

  let secretKey = localStorage.getItem(STORAGE_KEY) || "";
  let ttsEnabled = localStorage.getItem(TTS_KEY) === "1";
  let pendingImage = null; // { base64, mime, name }
  let mediaRecorder = null;
  let audioChunks = [];
  let isRecording = false;
  let busySending = false;
  let laptopActionBusy = false;
  let pendingVolumeLevel = null;
  let wakeLockSentinel = null;
  let activeSpeakBtn = null;

  const $ = (id) => document.getElementById(id);

  const loginScreen = $("login-screen");
  const appShell = $("app-shell");
  const loginForm = $("login-form");
  const secretInput = $("secret-input");
  const loginError = $("login-error");
  const headerStatus = $("header-status");
  const clearChatBtn = $("clear-chat-btn");
  const ttsToggle = $("tts-toggle");
  const refreshBtn = $("refresh-btn");
  const logoutBtn = $("logout-btn");
  const deskLiveResult = $("desk-live-result");
  const chatMessages = $("chat-messages");
  const chatForm = $("chat-form");
  const chatInput = $("chat-input");
  const sendBtn = $("send-btn");
  const micBtn = $("mic-btn");
  const attachBtn = $("attach-btn");
  const imageFileInput = $("image-file-input");
  const imagePreviewBar = $("image-preview-bar");
  const imagePreviewName = $("image-preview-name");
  const imageClearBtn = $("image-clear-btn");
  const toastEl = $("toast");

  function showToast(msg, ms = 2800) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      toastEl.hidden = true;
    }, ms);
  }

  function formatCOP(num) {
    const n = Math.round(Number(num || 0));
    return "$" + n.toLocaleString("es-CO");
  }

  async function acquireWakeLock() {
    try {
      if ("wakeLock" in navigator && !wakeLockSentinel) {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel.addEventListener("release", () => {
          wakeLockSentinel = null;
        });
      }
    } catch (_) {}
  }

  async function releaseWakeLock() {
    try {
      if (wakeLockSentinel) {
        await wakeLockSentinel.release();
        wakeLockSentinel = null;
      }
    } catch (_) {}
  }

  function stopSpeaking() {
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
    if (activeSpeakBtn) {
      activeSpeakBtn.textContent = "🔊 Escuchar";
      activeSpeakBtn = null;
    }
    releaseWakeLock();
  }

  function speakText(text, btnEl = null) {
    if (!("speechSynthesis" in window)) {
      showToast("Su navegador no soporta lectura en voz alta.");
      return;
    }
    const clean = String(text || "").replace(/[*_`#]/g, "").slice(0, 900).trim();
    if (!clean) return;
    stopSpeaking();
    try {
      const utt = new SpeechSynthesisUtterance(clean);
      utt.lang = "es-CO";
      utt.rate = 1.05;
      utt.onstart = () => {
        acquireWakeLock();
        if (btnEl) {
          activeSpeakBtn = btnEl;
          btnEl.textContent = "⏹️ Parar";
        }
      };
      const onFinish = () => {
        if (btnEl && activeSpeakBtn === btnEl) {
          btnEl.textContent = "🔊 Escuchar";
          activeSpeakBtn = null;
        }
        releaseWakeLock();
      };
      utt.onend = onFinish;
      utt.onerror = onFinish;
      window.speechSynthesis.speak(utt);
    } catch (_) {
      releaseWakeLock();
    }
  }

  function speakIfEnabled(text, btnEl = null) {
    if (!ttsEnabled) return;
    speakText(text, btnEl);
  }

  function updateTtsIcon() {
    ttsToggle.textContent = ttsEnabled ? "🔊" : "🔇";
  }

  async function apiFetch(path, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secretKey}`,
      ...(options.headers || {}),
    };
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.status === 401) {
      localStorage.removeItem(STORAGE_KEY);
      secretKey = "";
      appShell.hidden = true;
      loginScreen.hidden = false;
      throw new Error("Sesión expirada o clave inválida.");
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Error HTTP ${res.status}`);
    }
    return data;
  }

  async function copyToClipboard(text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(clean);
        showToast("Copiado al portapapeles 📋", 1700);
        return;
      }
    } catch (_) {}
    const ta = document.createElement("textarea");
    ta.value = clean;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast("Copiado al portapapeles 📋", 1700);
    } catch (_) {
      showToast("No se pudo copiar.");
    }
    ta.remove();
  }

  function appendMessage(role, text) {
    const div = document.createElement("div");
    div.className = `msg ${role}`;
    const bodySpan = document.createElement("div");
    bodySpan.textContent = text;
    div.appendChild(bodySpan);

    let speakBtn = null;
    if (role === "assistant" && text) {
      const actionsRow = document.createElement("div");
      actionsRow.className = "msg-actions-row";

      speakBtn = document.createElement("button");
      speakBtn.type = "button";
      speakBtn.className = "msg-speak-btn";
      speakBtn.textContent = "🔊 Escuchar";
      speakBtn.addEventListener("click", () => {
        if (activeSpeakBtn === speakBtn) {
          stopSpeaking();
        } else {
          speakText(text, speakBtn);
        }
      });

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "msg-speak-btn";
      copyBtn.textContent = "📋 Copiar";
      copyBtn.addEventListener("click", () => copyToClipboard(text));

      actionsRow.appendChild(speakBtn);
      actionsRow.appendChild(copyBtn);
      div.appendChild(actionsRow);
    }
    chatMessages.appendChild(div);
    chatMessages.scrollTop = chatMessages.scrollHeight;
    div._speakBtn = speakBtn;
    return div;
  }

  async function loadChatHistory() {
    try {
      const data = await apiFetch("/api/v1/chat/history");
      if (Array.isArray(data.messages) && data.messages.length > 0) {
        chatMessages.innerHTML = "";
        for (const m of data.messages) {
          appendMessage(m.role === "assistant" ? "assistant" : "user", m.text);
        }
      }
    } catch (_) {}
  }

  async function loadDashboard() {
    headerStatus.textContent = "Actualizando...";
    try {
      const d = await apiFetch("/api/v1/dashboard");
      const waOk = d.system?.whatsappStatus === "connected";
      headerStatus.textContent = `${waOk ? "En línea" : "WhatsApp: " + (d.system?.whatsappStatus || "?")} · ${d.desk?.online ? "PC Encendido" : "PC Offline"}`;

      $("sys-uptime").textContent = d.system?.uptimeStr || "--";
      $("st-wa").textContent = waOk ? `Conectado ✅` : `${d.system?.whatsappStatus || "Offline"} ⚠️`;
      $("st-wa").className = waOk ? "ok-text" : "warn-text";

      $("st-mongo").textContent = d.system?.mongoConnected ? "Conectado ✅" : "Desconectado ⚠️";
      $("st-mongo").className = d.system?.mongoConnected ? "ok-text" : "danger-text";

      $("st-desk").textContent = d.desk?.online ? "En línea ✅" : "Desconectado";
      $("st-desk").className = d.desk?.online ? "ok-text" : "muted";

      $("st-ram").textContent = `${d.system?.ramMb || 0} / ${d.system?.ramLimitMb || 512} MB`;

      // Módulo del portátil adaptativo según estado en línea
      const pcWrap = $("pc-control-wrapper");
      const pcPill = $("pc-online-pill");
      if (pcWrap) {
        pcWrap.style.opacity = d.desk?.online ? "1" : "0.55";
      }
      if (pcPill) {
        pcPill.textContent = d.desk?.online ? "En línea ✅" : "PC Apagado";
        pcPill.className = d.desk?.online ? "badge active-badge" : "badge";
      }

      // Modo No Molestar + vista de recados retenidos
      const bm = d.busyMode || {};
      const dndBadge = $("dnd-badge");
      const dndDetail = $("dnd-detail");
      const dndOffBtn = $("dnd-off-btn");
      const dndInboxEl = $("dnd-inbox-list");
      if (bm.active) {
        dndBadge.textContent = bm.minutesRemaining ? `Activo (${bm.minutesRemaining} min)` : "Activo";
        dndBadge.className = "badge active-badge";
        dndDetail.textContent = `Motivo: "${bm.reason || "ocupado"}" · ${bm.handledCount || 0} chat(s) atendido(s).`;
        dndOffBtn.hidden = false;
      } else {
        dndBadge.textContent = "Inactivo";
        dndBadge.className = "badge";
        dndDetail.textContent = "Atención normal sin filtro automático.";
        dndOffBtn.hidden = true;
      }
      if (dndInboxEl) {
        const inboxItems = Array.isArray(bm.inbox) ? bm.inbox : [];
        if (inboxItems.length > 0) {
          dndInboxEl.hidden = false;
          dndInboxEl.innerHTML = inboxItems
            .map(
              (it) =>
                `<div class="list-row"><div class="list-main"><div class="list-title">${it.vip ? "❤️ " : "📌 "}${escapeHtml(it.from)}</div><div class="list-sub">${escapeHtml(it.text)}</div></div></div>`
            )
            .join("");
        } else {
          dndInboxEl.hidden = true;
          dndInboxEl.innerHTML = "";
        }
      }

      // Finanzas
      const fin = d.finances || {};
      $("fin-month").textContent = fin.month || "--";
      $("fin-income").textContent = formatCOP(fin.income);
      $("fin-expense").textContent = formatCOP(fin.expense);
      $("fin-balance").textContent = formatCOP(fin.balance);
      const finRecent = $("fin-recent");
      finRecent.innerHTML = "";
      if (Array.isArray(fin.recent) && fin.recent.length > 0) {
        for (const item of fin.recent) {
          const row = document.createElement("div");
          row.className = "list-row";
          const isInc = item.type === "income";
          row.innerHTML = `
            <div class="list-main">
              <div class="list-title">${escapeHtml(item.description)}</div>
              <div class="list-sub">${escapeHtml(item.dateStr || "")}</div>
            </div>
            <div class="row-inline">
              <strong class="${isInc ? "pos" : "neg"}">${isInc ? "+" : "-"}${formatCOP(item.amount)}</strong>
              ${item.id ? `<button class="mini-action" data-delete-finance="${escapeHtml(item.id)}" title="Borrar movimiento">🗑️</button>` : ""}
            </div>
          `;
          finRecent.appendChild(row);
        }
      } else {
        finRecent.innerHTML = `<p class="muted">Sin movimientos registrados este mes.</p>`;
      }

      // Agenda
      const agenda = Array.isArray(d.agenda) ? d.agenda : [];
      $("agenda-count").textContent = String(agenda.length);
      const agendaList = $("agenda-list");
      agendaList.innerHTML = "";
      if (agenda.length === 0) {
        agendaList.innerHTML = `<p class="muted">Sin tareas pendientes.</p>`;
      } else {
        for (const t of agenda) {
          const row = document.createElement("div");
          row.className = "list-row";
          const overdueTag = t.overdue ? ` · <span class="warn-text">⚠️ Vencida</span>` : "";
          row.innerHTML = `
            <div class="list-main">
              <div class="list-title">${escapeHtml(t.title)}</div>
              <div class="list-sub">📅 ${escapeHtml(t.dueDate)} · ${escapeHtml(t.dueTime || "07:00")}${overdueTag}</div>
            </div>
            <button class="mini-action" data-complete-task="${escapeHtml(t.id)}">✓ Listo</button>
          `;
          agendaList.appendChild(row);
        }
      }

      // Notas rápidas 24/7
      const notes = Array.isArray(d.notes) ? d.notes : [];
      if ($("notes-count")) $("notes-count").textContent = String(notes.length);
      const notesList = $("notes-list");
      if (notesList) {
        notesList.innerHTML = "";
        if (notes.length === 0) {
          notesList.innerHTML = `<p class="muted">Sin notas rápidas guardadas.</p>`;
        } else {
          for (const n of notes) {
            const row = document.createElement("div");
            row.className = "list-row";
            row.innerHTML = `
              <div class="list-main">
                <div class="list-title">${escapeHtml(n.text)}</div>
                <div class="list-sub">📝 ${escapeHtml(n.createdAt || "")}</div>
              </div>
              <button class="mini-action" data-delete-note="${escapeHtml(n.id)}" title="Borrar nota">🗑️</button>
            `;
            notesList.appendChild(row);
          }
        }
      }

      // Correos recientes + Copiar OTP en 1 toque
      const emails = Array.isArray(d.emails) ? d.emails : [];
      if ($("emails-count")) $("emails-count").textContent = String(emails.length);
      const gmailList = $("gmail-recent-list");
      if (gmailList) {
        gmailList.innerHTML = "";
        if (emails.length === 0) {
          gmailList.innerHTML = `<p class="muted">Sin correos recientes en caché.</p>`;
        } else {
          for (const em of emails) {
            const row = document.createElement("div");
            row.className = "list-row";
            const otpBtn = em.otpCode
              ? `<button class="mini-action" data-copy-otp="${escapeHtml(em.otpCode)}">🔑 ${escapeHtml(em.otpCode)}</button>`
              : "";
            row.innerHTML = `
              <div class="list-main">
                <div class="list-title">[${escapeHtml(em.account)}] ${escapeHtml(em.subject)}</div>
                <div class="list-sub">${escapeHtml(em.from)}</div>
              </div>
              ${otpBtn}
            `;
            gmailList.appendChild(row);
          }
        }
      }

      // Rutinas
      const routines = Array.isArray(d.routines) ? d.routines : [];
      $("routines-count").textContent = String(routines.length);
      const routinesList = $("routines-list");
      routinesList.innerHTML = "";
      if (routines.length === 0) {
        routinesList.innerHTML = `<p class="muted">Sin rutinas activas.</p>`;
      } else {
        for (const r of routines) {
          const row = document.createElement("div");
          row.className = "list-row";
          row.innerHTML = `
            <div class="list-main">
              <div class="list-title">${escapeHtml(r.contactName)} · ${escapeHtml(r.time)}</div>
              <div class="list-sub">${escapeHtml(r.message)} (${r.recurring ? "Diario" : escapeHtml(r.specificDate || "Una vez")})</div>
            </div>
            <button class="mini-action" data-cancel-routine="${escapeHtml(r.id)}">Cancelar</button>
          `;
          routinesList.appendChild(row);
        }
      }
    } catch (err) {
      headerStatus.textContent = "Sin conexión";
      showToast(err.message);
    }
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Tabs
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
      if (target !== "chat") loadDashboard();
    });
  });

  // Login
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.hidden = true;
    secretKey = secretInput.value.trim();
    if (!secretKey) return;
    $("login-btn").disabled = true;
    try {
      await apiFetch("/api/v1/auth/verify", { method: "POST" });
      localStorage.setItem(STORAGE_KEY, secretKey);
      loginScreen.hidden = true;
      appShell.hidden = false;
      updateTtsIcon();
      await Promise.all([loadChatHistory(), loadDashboard()]);
    } catch (err) {
      loginError.textContent = err.message;
      loginError.hidden = false;
    } finally {
      $("login-btn").disabled = false;
    }
  });

  logoutBtn.addEventListener("click", () => {
    if (!confirm("¿Cerrar sesión en este dispositivo?")) return;
    localStorage.removeItem(STORAGE_KEY);
    secretKey = "";
    secretInput.value = "";
    appShell.hidden = true;
    loginScreen.hidden = false;
  });

  clearChatBtn.addEventListener("click", async () => {
    if (!confirm("¿Limpiar el historial de este chat? (Sus recuerdos, agenda y finanzas no se borran).")) return;
    try {
      await apiFetch("/api/v1/chat/history", { method: "DELETE" });
      chatMessages.innerHTML = "";
      appendMessage("assistant", "Chat limpio, Señor Carlos. ¿En qué le ayudo ahora?");
      showToast("Historial del chat limpiado 🧹", 2000);
    } catch (err) {
      showToast(err.message);
    }
  });

  ttsToggle.addEventListener("click", () => {
    ttsEnabled = !ttsEnabled;
    localStorage.setItem(TTS_KEY, ttsEnabled ? "1" : "0");
    updateTtsIcon();
    if (!ttsEnabled && "speechSynthesis" in window) window.speechSynthesis.cancel();
    showToast(ttsEnabled ? "Voz activada 🔊" : "Voz silenciada 🔇", 1600);
  });

  refreshBtn.addEventListener("click", () => {
    loadDashboard();
    showToast("Estado actualizado", 1500);
  });

  // Imagen adjunta con compresión automática en <canvas> (evita HTTP 413 en fotos de cámara de 10 MB)
  async function compressImageFile(file, maxSide = 1400, quality = 0.78) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("No se pudo leer la imagen."));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve({ base64: String(reader.result || ""), mime: file.type || "image/jpeg" });
        img.onload = () => {
          try {
            let { width, height } = img;
            if (width > maxSide || height > maxSide) {
              const scale = maxSide / Math.max(width, height);
              width = Math.round(width * scale);
              height = Math.round(height * scale);
            }
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0, width, height);
            const dataUrl = canvas.toDataURL("image/jpeg", quality);
            resolve({ base64: dataUrl, mime: "image/jpeg" });
          } catch (_) {
            resolve({ base64: String(reader.result || ""), mime: file.type || "image/jpeg" });
          }
        };
        img.src = String(reader.result || "");
      };
      reader.readAsDataURL(file);
    });
  }

  attachBtn.addEventListener("click", () => imageFileInput.click());
  imageFileInput.addEventListener("change", async () => {
    const file = imageFileInput.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file);
      pendingImage = {
        base64: compressed.base64,
        mime: compressed.mime,
        name: file.name || "imagen.jpg",
      };
      imagePreviewName.textContent = `📷 ${pendingImage.name} (optimizada)`;
      imagePreviewBar.hidden = false;
    } catch (err) {
      showToast(err.message);
    }
  });
  imageClearBtn.addEventListener("click", () => {
    pendingImage = null;
    imageFileInput.value = "";
    imagePreviewBar.hidden = true;
  });

  // Enviar mensaje texto/imagen
  chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busySending) return;
    const text = chatInput.value.trim();
    if (!text && !pendingImage) return;

    busySending = true;
    sendBtn.disabled = true;
    const imgToSend = pendingImage;
    chatInput.value = "";
    pendingImage = null;
    imageFileInput.value = "";
    imagePreviewBar.hidden = true;

    appendMessage("user", text || `📷 ${imgToSend.name}`);
    const thinkingEl = appendMessage("system-note", "LILA está pensando...");

    try {
      const payload = { message: text };
      if (imgToSend) {
        payload.imageBase64 = imgToSend.base64;
        payload.imageMime = imgToSend.mime;
      }
      const res = await apiFetch("/api/v1/chat", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      thinkingEl.remove();
      const msgEl = appendMessage("assistant", res.reply);
      speakIfEnabled(res.reply, msgEl._speakBtn);
    } catch (err) {
      thinkingEl.remove();
      appendMessage("system-note", `⚠️ ${err.message}`);
    } finally {
      busySending = false;
      sendBtn.disabled = false;
    }
  });

  // Micrófono (Groq Whisper)
  micBtn.addEventListener("click", async () => {
    if (busySending) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast("Su navegador no soporta grabación de audio.");
      return;
    }

    if (isRecording && mediaRecorder) {
      mediaRecorder.stop();
      return;
    }

    let stream = null;
    let recSafetyTimer = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : MediaRecorder.isTypeSupported("audio/mp4")
        ? "audio/mp4"
        : "";
      mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunks = [];
      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunks.push(ev.data);
      };
      mediaRecorder.onstop = async () => {
        clearTimeout(recSafetyTimer);
        if (stream) stream.getTracks().forEach((t) => t.stop());
        isRecording = false;
        micBtn.classList.remove("recording");
        micBtn.textContent = "🎤";

        const finalMime = mimeType || mediaRecorder.mimeType || "audio/webm";
        const blob = new Blob(audioChunks, { type: finalMime });
        if (blob.size < 400) {
          showToast("Audio muy corto, intente de nuevo.");
          return;
        }
        const reader = new FileReader();
        reader.onloadend = async () => {
          busySending = true;
          sendBtn.disabled = true;
          const noteEl = appendMessage("system-note", "🎙️ Transcribiendo y procesando voz...");
          try {
            const res = await apiFetch("/api/v1/voice", {
              method: "POST",
              body: JSON.stringify({ audioBase64: String(reader.result || ""), mimeType: finalMime }),
            });
            noteEl.remove();
            appendMessage("user", `🎙️ ${res.transcript}`);
            const msgEl = appendMessage("assistant", res.reply);
            speakIfEnabled(res.reply, msgEl._speakBtn);
          } catch (err) {
            noteEl.remove();
            appendMessage("system-note", `⚠️ ${err.message}`);
          } finally {
            busySending = false;
            sendBtn.disabled = false;
          }
        };
        reader.readAsDataURL(blob);
      };

      mediaRecorder.start();
      isRecording = true;
      micBtn.classList.add("recording");
      micBtn.textContent = "⏹️";
      recSafetyTimer = setTimeout(() => {
        if (isRecording && mediaRecorder && mediaRecorder.state === "recording") {
          mediaRecorder.stop();
        }
      }, 90000);
      showToast("Grabando... toque ⏹️ para enviar", 2200);
    } catch (err) {
      clearTimeout(recSafetyTimer);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      isRecording = false;
      micBtn.classList.remove("recording");
      micBtn.textContent = "🎤";
      showToast("No se pudo iniciar el micrófono.");
    }
  });

  // Modo No Molestar (1 toque)
  document.querySelectorAll("[data-dnd-min]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mins = Number(btn.dataset.dndMin || 0);
      try {
        const res = await apiFetch("/api/v1/actions/busy-mode", {
          method: "POST",
          body: JSON.stringify({ active: true, reason: "activado desde LILA Mobile", durationMinutes: mins }),
        });
        showToast(mins > 0 ? `Modo No Molestar activo (${mins} min)` : "Modo No Molestar activo");
        loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  $("dnd-off-btn").addEventListener("click", async () => {
    try {
      await apiFetch("/api/v1/actions/busy-mode", {
        method: "POST",
        body: JSON.stringify({ active: false }),
      });
      showToast("Modo No Molestar desactivado");
      loadDashboard();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Control del Portátil y Multimedia (1 toque anti-lag + último volumen siempre garantizado)
  async function sendLaptopAction(payload, isPower = false) {
    if (laptopActionBusy) {
      if (payload.action === "set_volume" && typeof payload.level === "number") {
        pendingVolumeLevel = payload.level;
      }
      return;
    }
    laptopActionBusy = true;
    if (deskLiveResult) {
      deskLiveResult.hidden = false;
      deskLiveResult.textContent = "⚡ Ejecutando en LILA Desk...";
    }
    try {
      const res = await apiFetch("/api/v1/actions/laptop", {
        method: "POST",
        body: JSON.stringify({ ...payload, confirmed: isPower }),
      });
      const liveMsg = res.result || res.message || "Listo.";
      if (deskLiveResult) {
        deskLiveResult.hidden = false;
        deskLiveResult.textContent = `💻 ${liveMsg}`;
      }
      if (res.imageBase64 && $("desk-screenshot-img") && $("desk-screenshot-wrap")) {
        $("desk-screenshot-img").src = res.imageBase64;
        if ($("desk-screenshot-dl")) {
          $("desk-screenshot-dl").href = res.imageBase64;
          $("desk-screenshot-dl").download = `captura_lila_${Date.now()}.jpg`;
        }
        $("desk-screenshot-wrap").hidden = false;
      }
      const mPct = String(liveMsg).match(/(\d{1,3})\s*%/);
      if (
        mPct &&
        pendingVolumeLevel === null &&
        $("vol-slider") &&
        (payload.action === "vol_up" || payload.action === "vol_down" || payload.action === "set_volume")
      ) {
        const pct = Math.max(0, Math.min(100, parseInt(mPct[1], 10)));
        $("vol-slider").value = String(pct);
        $("vol-slider-val").textContent = `${pct}%`;
      }
      showToast(liveMsg, 3200);
    } catch (err) {
      if (deskLiveResult) {
        deskLiveResult.hidden = false;
        deskLiveResult.textContent = `⚠️ ${err.message}`;
      }
      showToast(err.message, 3200);
    } finally {
      laptopActionBusy = false;
      if (pendingVolumeLevel !== null) {
        const nextLvl = pendingVolumeLevel;
        pendingVolumeLevel = null;
        sendLaptopAction({ action: "set_volume", level: nextLvl }, false);
      }
    }
  }

  document.querySelectorAll("[data-laptop]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.dataset.laptop;
      const isPower = btn.dataset.power === "true";
      if (isPower) {
        const labels = { shutdown: "APAGAR", restart: "REINICIAR", sleep: "SUSPENDER" };
        if (!confirm(`⚠️ ¿Confirma que desea ${labels[action] || action.toUpperCase()} su portátil remotamente?`)) return;
      }
      await sendLaptopAction({ action }, isPower);
    });
  });

  const screenshotCloseBtn = $("desk-screenshot-close");
  if (screenshotCloseBtn && $("desk-screenshot-wrap")) {
    screenshotCloseBtn.addEventListener("click", () => {
      $("desk-screenshot-wrap").hidden = true;
      if ($("desk-screenshot-img")) $("desk-screenshot-img").src = "";
    });
  }
  const screenshotImgEl = $("desk-screenshot-img");
  const lightboxEl = $("img-lightbox");
  const lightboxPic = $("img-lightbox-pic");
  const lightboxClose = $("img-lightbox-close");
  if (screenshotImgEl && lightboxEl && lightboxPic) {
    screenshotImgEl.addEventListener("click", () => {
      if (!screenshotImgEl.src) return;
      lightboxPic.src = screenshotImgEl.src;
      lightboxEl.hidden = false;
    });
    const closeLb = () => {
      lightboxEl.hidden = true;
      lightboxPic.src = "";
    };
    if (lightboxClose) lightboxClose.addEventListener("click", closeLb);
    lightboxEl.addEventListener("click", (ev) => {
      if (ev.target === lightboxEl) closeLb();
    });
  }

  // Deslizador de volumen exacto (envía 1 sola petición al soltar el dedo, 0 lag)
  const volSlider = $("vol-slider");
  const volSliderVal = $("vol-slider-val");
  if (volSlider && volSliderVal) {
    volSlider.addEventListener("input", () => {
      volSliderVal.textContent = `${volSlider.value}%`;
    });
    volSlider.addEventListener("change", () => {
      const lvl = Number(volSlider.value);
      volSliderVal.textContent = `${lvl}%`;
      sendLaptopAction({ action: "set_volume", level: lvl }, false);
    });
  }

  // Formularios rápidos (+ Movimiento y + Tarea) con 0 tokens de IA
  $("toggle-fin-form").addEventListener("click", () => {
    $("quick-fin-form").hidden = !$("quick-fin-form").hidden;
  });
  $("quick-fin-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const amount = Number($("qf-amount").value || 0);
    const description = $("qf-desc").value.trim();
    const type = $("qf-type").value;
    if (!amount || !description) return;
    try {
      await apiFetch("/api/v1/actions/finance", {
        method: "POST",
        body: JSON.stringify({ amount, description, type }),
      });
      $("qf-amount").value = "";
      $("qf-desc").value = "";
      $("quick-fin-form").hidden = true;
      showToast("Movimiento guardado ✅");
      loadDashboard();
    } catch (err) {
      showToast(err.message);
    }
  });

  $("toggle-task-form").addEventListener("click", () => {
    $("quick-task-form").hidden = !$("quick-task-form").hidden;
  });
  $("quick-task-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = $("qt-title").value.trim();
    const dueDate = $("qt-date").value;
    if (!title || !dueDate) return;
    try {
      await apiFetch("/api/v1/actions/agenda", {
        method: "POST",
        body: JSON.stringify({ action: "create", title, dueDate }),
      });
      $("qt-title").value = "";
      $("qt-date").value = "";
      $("quick-task-form").hidden = true;
      showToast("Tarea agregada ✅");
      loadDashboard();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Diagnóstico / Reparación
  async function runDiag(applyFix) {
    const out = $("diag-output");
    out.hidden = false;
    out.textContent = applyFix ? "Ejecutando autoreparación..." : "Ejecutando autodiagnóstico...";
    try {
      const res = await apiFetch("/api/v1/actions/diagnose", {
        method: "POST",
        body: JSON.stringify({ applyFix }),
      });
      out.textContent = res.report || "Completado.";
      loadDashboard();
    } catch (err) {
      out.textContent = `Error: ${err.message}`;
    }
  }
  $("diag-check-btn").addEventListener("click", () => runDiag(false));
  $("diag-fix-btn").addEventListener("click", () => runDiag(true));

  // Portapapeles Universal (1 toque -> Ctrl + V en Windows vía SSE)
  const clipPcBtn = $("btn-send-clipboard-pc");
  if (clipPcBtn) {
    clipPcBtn.addEventListener("click", async () => {
      let clipText = "";
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          clipText = String((await navigator.clipboard.readText()) || "").trim();
        }
      } catch (_) {}
      if (!clipText) {
        clipText = String(prompt("Pegue el texto o enlace para enviarlo al portapapeles de su portátil:") || "").trim();
      }
      if (!clipText) return;
      try {
        await apiFetch("/api/v1/clipboard", {
          method: "POST",
          body: JSON.stringify({ text: clipText, source: "mobile_app" }),
        });
        showToast("📋 Enviado al portapapeles del PC (listo para Ctrl + V)", 2600);
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // Notas rápidas 24/7 (Segundo Cerebro)
  const quickNoteForm = $("quick-note-form");
  if (quickNoteForm) {
    quickNoteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const inp = $("qn-text");
      const text = String(inp?.value || "").trim();
      if (!text) return;
      try {
        await apiFetch("/api/v1/notes", {
          method: "POST",
          body: JSON.stringify({ text }),
        });
        if (inp) inp.value = "";
        showToast("Nota guardada 📝");
        loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // Delegación para completar tarea / cancelar rutina / borrar finanzas / borrar nota / copiar OTP
  document.addEventListener("click", async (e) => {
    const otpBtn = e.target.closest("[data-copy-otp]");
    if (otpBtn) {
      copyToClipboard(otpBtn.dataset.copyOtp);
      return;
    }

    const delFinBtn = e.target.closest("[data-delete-finance]");
    if (delFinBtn) {
      const id = delFinBtn.dataset.deleteFinance;
      if (!confirm("¿Eliminar este movimiento financiero?")) return;
      try {
        await apiFetch(`/api/v1/actions/finance/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast("Movimiento eliminado 🗑️");
        loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const delNoteBtn = e.target.closest("[data-delete-note]");
    if (delNoteBtn) {
      const id = delNoteBtn.dataset.deleteNote;
      try {
        await apiFetch(`/api/v1/notes/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast("Nota eliminada");
        loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const taskBtn = e.target.closest("[data-complete-task]");
    if (taskBtn) {
      const id = taskBtn.dataset.completeTask;
      try {
        await apiFetch("/api/v1/actions/agenda", {
          method: "POST",
          body: JSON.stringify({ action: "complete", taskQuery: id }),
        });
        showToast("Tarea completada ✅");
        loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const routineBtn = e.target.closest("[data-cancel-routine]");
    if (routineBtn) {
      const id = routineBtn.dataset.cancelRoutine;
      if (!confirm("¿Cancelar definitivamente esta rutina?")) return;
      try {
        await apiFetch("/api/v1/actions/routine", {
          method: "POST",
          body: JSON.stringify({ routineId: id }),
        });
        showToast("Rutina cancelada");
        loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  // Registrar Service Worker para instalación PWA
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/app/sw.js").catch(() => {});
  }

  // Arranque automático si ya tiene clave guardada
  async function boot() {
    updateTtsIcon();
    if (!secretKey) {
      loginScreen.hidden = false;
      appShell.hidden = true;
      return;
    }
    try {
      await apiFetch("/api/v1/auth/verify", { method: "POST" });
      loginScreen.hidden = true;
      appShell.hidden = false;
      await Promise.all([loadChatHistory(), loadDashboard()]);
    } catch (_) {
      loginScreen.hidden = false;
      appShell.hidden = true;
    }
  }

  boot();
})();
