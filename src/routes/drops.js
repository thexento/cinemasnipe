/**
 * Drop snipe routes: arm a coming-soon movie watch (polls showtimes, snags seats at drop).
 */
"use strict";

const { sendJson, readBody } = require("../utils/http");
const store = require("../sniper/store");
const drop = require("../sniper/drop");

module.exports = async function handleDrops(req, res, url, p) {
  if (p === "/api/drops" && req.method === "POST") {
    const body = await readBody(req);
    const { snipe, error } = drop.create(body);
    if (error) {
      sendJson(res, 400, { error });
      return true;
    }
    store.addSnipe(snipe);
    sendJson(res, 200, { snipe: store.publicSnipe(snipe) });
    return true;
  }

  return false;
};
