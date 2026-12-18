/**
 * Extractor liviano de cuerpo limpio para correos de Gmail (text/plain o HTML sin etiquetas).
 * Recorta a maxChars para cuidar RAM y ancho de banda en Render.
 */

function extractCleanEmailBody(payload, maxChars = 1000) {
  if (!payload || typeof payload !== "object") return "";
  const decodeB64Url = (raw) => {
    try {
      const norm = String(raw || "").replace(/-/g, "+").replace(/_/g, "/");
      return Buffer.from(norm, "base64").toString("utf-8");
    } catch (_) {
      return "";
    }
  };
  let plain = "";
  let htmlText = "";
  const walk = (part) => {
    if (!part) return;
    const mime = String(part.mimeType || "").toLowerCase();
    if (part.body && part.body.data) {
      if (mime === "text/plain" && !plain) plain = decodeB64Url(part.body.data);
      else if (mime === "text/html" && !htmlText) htmlText = decodeB64Url(part.body.data);
    }
    if (Array.isArray(part.parts)) {
      for (const p of part.parts) walk(p);
    }
  };
  walk(payload);
  let text = plain;
  if (!text && htmlText) {
    text = htmlText
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<[^>]+>/g, " ");
  }
  text = String(text || "").replace(/\s+/g, " ").trim();
  return text.length > maxChars ? text.slice(0, maxChars) + "..." : text;
}

module.exports = { extractCleanEmailBody };
