"use strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowMs = () => Date.now();

module.exports = { sleep, nowMs };
