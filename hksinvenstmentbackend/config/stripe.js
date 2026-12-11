const Stripe = require('stripe');

const key = process.env.STRIPE_SECRET_KEY;

if (!key) {
    throw new Error('STRIPE_SECRET_KEY is missing in .env');
}

// TESTING GUARD: refuse to start with a live key
// (when we go live later, set ALLOW_LIVE_STRIPE=true on purpose)
const isTestKey = /^(sk|rk)_test_/.test(key);
if (!isTestKey && process.env.ALLOW_LIVE_STRIPE !== 'true') {
    throw new Error('Live Stripe key detected. Use a sk_test_ key while testing.');
}

const stripe = new Stripe(key);

// Page the customer returns to after paying (the page reads ?session_id=...)
const rawReturnPath = (process.env.PAYMENT_RETURN_PATH || '/contact').trim();

const paymentConfig = {
    priceCents: parseInt(process.env.APPOINTMENT_PRICE_CENTS || '100', 10),
    currency: (process.env.PAYMENT_CURRENCY || 'cad').toLowerCase(),
    holdMinutes: parseInt(process.env.SLOT_HOLD_MINUTES || '30', 10),
    clientUrl: (process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/+$/, ''),
    returnPath: rawReturnPath.startsWith('/') ? rawReturnPath : `/${rawReturnPath}`,
    productName: 'Financial Consultation'
};

if (!Number.isInteger(paymentConfig.priceCents) || paymentConfig.priceCents < 50) {
    throw new Error('APPOINTMENT_PRICE_CENTS must be a whole number of at least 50');
}

module.exports = { stripe, paymentConfig };