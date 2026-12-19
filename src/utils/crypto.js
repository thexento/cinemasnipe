/**
 * QFX reserve-seats envelope encryption + seat list transformation.
 *
 * The website wraps its reserve payload with a fresh AES-256-GCM key, encrypts the
 * payload with it, and encrypts the AES key with QFX's RSA-OAEP-SHA256 public key:
 *   POST /reserve-seats  { a: base64(iv), b: base64(encrypted key), c: base64(ciphertext) }
 */
"use strict";

const crypto = require("crypto");

const RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4jY/ZlNTI4t/ht1Z/jgK
uSF4KuI0jZXQT+Ap6JOSVaYwab8LrSU2KsLs+znvoQ/hVEo9Purekf/xZmiwOQ2V
S6VPBYAUC5N+MGhzS2eAXfnoRyPh1F+9zivjjcjvSbVDMmTw4yfmEHneisN49QyB
4tGEFXyTfbXdZioZUzPjgMtiyfoC2IjkVJ1UZ3lT8tXutozCjG0NB3SLNrbhcX2d
c8LTSHAA21y/yiqP4DZjIFNnL+PMfiwErLy5KC1fVw5Do87uYaA2mNIZb2+SuFQx
k5YCAxb64f1Iv4a9Tf2uiGele7yJBAqPqNmZHCLnMNeOk3G7LfzMpwwHM/qTXtrr
AwIDAQAB
-----END PUBLIC KEY-----`;

const newReservationId = () => Math.floor(1e8 + Math.random() * 9e8);

let rsaKeyPromise = null;

function getRsaKey() {
  if (!rsaKeyPromise) {
    rsaKeyPromise = crypto.subtle
      .importKey(
        "spki",
        Buffer.from(RSA_PUBLIC_KEY.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g, ""), "base64"),
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["encrypt"]
      )
      .catch((e) => {
        rsaKeyPromise = null;
        throw e;
      });
  }
  return rsaKeyPromise;
}

/** Encrypts a reserve-seats payload into QFX's {a, b, c} envelope. */
async function encryptPayload(data) {
  const key = await getRsaKey();
  const aesKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, new TextEncoder().encode(JSON.stringify(data)));
  const rawKey = await crypto.subtle.exportKey("raw", aesKey);
  const encKey = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, rawKey);
  return JSON.stringify({
    a: Buffer.from(iv).toString("base64"),
    b: Buffer.from(encKey).toString("base64"),
    c: Buffer.from(cipher).toString("base64"),
  });
}

/** Turns raw seat-layout seats into the payload structure QFX's /reserve-seats expects. */
function buildReservePayload(seats, rid, ssId, cinemaId) {
  return {
    groupRateCard: true,
    seat_layout_id: seats.map((s) => Number(s.sl_id)),
    seat_type_id: seats.map((s) => s.sst_id),
    newSeatLayout: seats.map((s) => {
      const g = (s.rate_card_group && s.rate_card_group[0]) || {};
      return {
        rate_card_id: g.rate_card_id,
        tt_id: g.tt_id,
        rc_g_id: g.rc_g_id,
        rcg_c_id: g.rcg_c_id,
        tt_name: g.tt_name,
        seat_type_id: s.sst_id,
        status: false,
      };
    }),
    schedule_show_id: Number(ssId),
    reservation_id: rid,
    isVipOrBlockSeats: seats.some((s) => s.seat_reserve_type_id == 5 || s.seat_reserve_type_id == 12),
    cinema_id: Number(cinemaId),
    gogo_ss_id: null,
    gogo_booking_type_id: 0,
    specialRequest: "",
    is_website: true,
  };
}

module.exports = { newReservationId, encryptPayload, buildReservePayload };
