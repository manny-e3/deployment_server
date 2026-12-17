// Minimal Paystack client (https://paystack.com/docs/api/): plain fetch, no SDK.
// Amounts are in the currency's minor unit (kobo for NGN). The secret key never leaves the API.
// The key and the Pro plan come from the platform console, else from .env (utils/paymentConfig).
const crypto = require('node:crypto');
const paymentConfig = require('./paymentConfig');
const { BusinessRuleError } = require('./errors');
const { logger } = require('./logger');

const BASE = 'https://api.paystack.co';

/** Whether checkout can work: a secret key and a Pro plan are both set. */
async function isConfigured() {
  const { secretKey, proPlanCode } = await paymentConfig.current();
  return Boolean(secretKey && proPlanCode);
}

const proPlanCode = async () => (await paymentConfig.current()).proPlanCode;

/** One API call with a given key. Returns `data` from Paystack's { status, message, data } answer. */
async function requestWith(secretKey, method, path, body) {
  let res;
  let json;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    json = await res.json().catch(() => null);
  } catch (err) {
    logger.error({ err, path }, 'Paystack request failed');
    throw new BusinessRuleError('PAYMENT_PROVIDER_ERROR', 'The payment provider could not be reached. Try again in a minute.');
  }
  if (!res.ok || !json?.status) {
    logger.warn({ path, status: res.status, message: json?.message }, 'Paystack refused a request');
    const code = res.status === 401 ? 'PAYMENT_KEY_INVALID' : res.status === 404 ? 'PAYMENT_NOT_FOUND' : 'PAYMENT_PROVIDER_ERROR';
    throw new BusinessRuleError(code, json?.message || 'The payment provider refused the request.');
  }
  // Some calls (updating a plan) answer with a message and no data.
  return json.data ?? { message: json.message };
}

/** One API call with the key in force. */
async function request(method, path, body) {
  const { secretKey } = await paymentConfig.current();
  if (!secretKey) throw new BusinessRuleError('BILLING_DISABLED', 'Billing is not set up on this server.');
  return requestWith(secretKey, method, path, body);
}

/** Whether a webhook body really came from Paystack: HMAC-SHA512 of the raw body with the secret key. */
async function verifySignature(rawBody, signature) {
  const { secretKey } = await paymentConfig.current();
  if (!secretKey || typeof signature !== 'string' || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  const expected = crypto.createHmac('sha512', secretKey).update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

module.exports = { request, requestWith, verifySignature, isConfigured, proPlanCode };
