/**
 * Token settings: read status, save a custom bearer token, or reset to the built-in key.
 */
"use strict";

const { config, saveConfig, DEFAULT_TOKEN } = require("../config");
const { sendJson, readBody } = require("../utils/http");

module.exports = async function handleConfig(req, res, url, p) {
  if (p !== "/api/config") return false;

  if (req.method === "GET") {
    const t = config.token || "";
    sendJson(res, 200, {
      has_token: !!t,
      token_preview: t ? t.slice(0, 14) + "…" + t.slice(-6) : null,
      using_default: t === DEFAULT_TOKEN,
    });
    return true;
  }

  if (req.method === "PUT") {
    const body = await readBody(req);
    if (body.reset) {
      config.token = DEFAULT_TOKEN;
      saveConfig();
      sendJson(res, 200, { ok: true, using_default: true });
      return true;
    }
    let token = String(body.token || "").trim();
    if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, "");
    if (!token) {
      sendJson(res, 400, { error: "token is required (or pass reset:true)" });
      return true;
    }
    config.token = token;
    saveConfig();
    sendJson(res, 200, { ok: true, using_default: token === DEFAULT_TOKEN });
    return true;
  }

  return false;
};
