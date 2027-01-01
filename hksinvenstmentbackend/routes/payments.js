const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { stripe, paymentConfig } = require('../config/stripe');
const Appointment = require('../models/AppointmentSchema');
const { DailySchedule, ALL_TIME_SLOTS } = require('../models/DailySchedule');
const { releaseHold, releaseExpiredHolds } = require('../utils/holds');
const { confirmPaymentFromSession } = require('../utils/confirmPayment');

const EMBEDDED_UI_MODE = process.env.STRIPE_EMBEDDED_UI_MODE || 'embedded_page';
const MIN_CHARGE_CENTS = 50; // Stripe minimum for CAD
const SESSION_ID_REGEX = /^cs_(test|live)_[A-Za-z0-9]+$/;

// Reason for contact (keep same as frontend AppointmentSection.jsx)
const CONTACT_REASONS = [
    'Financial Planning',
    'TFSA/RRSP/FHSA Investment',
    'Design your own portfolio'
];

// ============================================
// HELPER: check a coupon code with Stripe
// ============================================
async function checkPromoCode(rawCode) {
    const invalid = (message) => ({ ok: false, message });
    const code = String(rawCode || '').trim();

    if (!code) return invalid('Please enter a coupon code');

    const list = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
    const promo = list.data[0];

    if (!promo) return invalid('Invalid or expired coupon code');

    if (promo.expires_at && promo.expires_at * 1000 < Date.now()) {
        return invalid('This coupon has expired');
    }
    if (promo.max_redemptions && promo.times_redeemed >= promo.max_redemptions) {
        return invalid('This coupon has reached its usage limit');
    }

    // Coupon location depends on API version
    let coupon = promo.promotion?.coupon || promo.coupon;
    if (typeof coupon === 'string') {
        coupon = await stripe.coupons.retrieve(coupon);
    }
    if (!coupon || !coupon.valid) return invalid('This coupon is no longer valid');

    const price = paymentConfig.priceCents;
    const currency = paymentConfig.currency;

    const minAmount = promo.restrictions?.minimum_amount;
    if (minAmount && (promo.restrictions.minimum_amount_currency !== currency || price < minAmount)) {
        return invalid('This coupon cannot be used for this booking');
    }
    if (coupon.amount_off && coupon.currency !== currency) {
        return invalid('This coupon is not valid for this currency');
    }

    let discount = coupon.percent_off
        ? Math.round((price * coupon.percent_off) / 100)
        : (coupon.amount_off || 0);
    discount = Math.min(discount, price);
    const finalAmount = price - discount;

    // Covers 100% off too (not supported yet)
    if (finalAmount < MIN_CHARGE_CENTS) {
        return invalid('This coupon cannot be used for this booking');
    }

    return { ok: true, promo, coupon, code: promo.code, discountAmount: discount, finalAmount };
}

// ============================================
// ROUTE 0: GET /payments/config
// The frontend shows the price from here (no hardcoded price)
// ============================================
router.get('/config', (req, res) => {
    res.json({
        success: true,
        data: {
            priceCents: paymentConfig.priceCents,
            currency: paymentConfig.currency,
            productName: paymentConfig.productName
        }
    });
});

// ============================================
// ROUTE 1: POST /payments/validate-coupon  (Apply button)
// ============================================
router.post(
    '/validate-coupon',
    [body('couponCode').trim().notEmpty().withMessage('Coupon code is required').isLength({ max: 50 })],
    async (req, res) => {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({ success: false, message: errors.array()[0].msg });
            }

            const result = await checkPromoCode(req.body.couponCode);
            if (!result.ok) {
                return res.status(400).json({ success: false, valid: false, message: result.message });
            }

            res.json({
                success: true,
                valid: true,
                code: result.code,
                currency: paymentConfig.currency,
                originalAmount: paymentConfig.priceCents,
                discountAmount: result.discountAmount,
                finalAmount: result.finalAmount
            });
        } catch (error) {
            console.error('❌ validate-coupon error:', error.message);
            res.status(500).json({ success: false, message: 'Could not check the coupon. Please try again.' });
        }
    }
);

// ============================================
// ROUTE 2: POST /payments/create-checkout-session
// Holds the slot, then creates the embedded Stripe Checkout session
// ============================================
const validateBooking = [
    body('name').trim().notEmpty().withMessage('Name is required').isLength({ min: 2 }).withMessage('Name must be at least 2 characters'),
    body('email').trim().notEmpty().withMessage('Email is required').isEmail().withMessage('Invalid email address').normalizeEmail(),
    body('phone').trim().notEmpty().withMessage('Phone is required').matches(/^[0-9\-\+ ]+$/).withMessage('Invalid phone number'),
    body('date').notEmpty().withMessage('Date is required').matches(/^\d{4}-\d{2}-\d{2}$/).withMessage('Date must be in YYYY-MM-DD format'),
    body('time').trim().notEmpty().withMessage('Time is required').isIn(ALL_TIME_SLOTS).withMessage('Invalid time slot'),
    body('reason').trim().notEmpty().withMessage('Please select a reason for contact').isIn(CONTACT_REASONS).withMessage('Invalid reason for contact'),
    body('message').optional().trim().isLength({ max: 500 }).withMessage('Message cannot exceed 500 characters'),
    body('couponCode').optional({ values: 'falsy' }).trim().isLength({ max: 50 }),
    body('previousSessionId').optional({ values: 'falsy' }).trim().matches(SESSION_ID_REGEX).withMessage('Invalid previous session')
];

router.post('/create-checkout-session', validateBooking, async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, errors: errors.array(), message: errors.array()[0].msg });
        }

        const { name, email, phone, date, time, reason, message, couponCode, previousSessionId } = req.body;
        const { priceCents, currency, productName, clientUrl, returnPath } = paymentConfig;

        // 1. Not a past date
        const todayStr = new Date().toISOString().split('T')[0];
        if (date < todayStr) {
            return res.status(400).json({ success: false, message: 'Cannot book appointment for past date' });
        }

        // 2. Day off / custom schedule / default hours
        const schedule = await DailySchedule.findOne({ date });
        if (schedule && schedule.isOff) {
            return res.status(400).json({ success: false, message: 'This date is not available for appointments' });
        }
        if (schedule && !schedule.customSlots.includes(time)) {
            return res.status(400).json({ success: false, message: 'This time slot is not available on this date' });
        }
        if (!schedule) {
            const hour = parseInt(time.split(':')[0]);
            if (hour < 10 || hour >= 18) {
                return res.status(400).json({ success: false, message: 'This time slot is not available on this date' });
            }
        }

        // 3. Coupon (checked BEFORE holding the slot)
        let promoResult = null;
        if (couponCode && couponCode.trim()) {
            promoResult = await checkPromoCode(couponCode);
            if (!promoResult.ok) {
                return res.status(400).json({ success: false, message: promoResult.message });
            }
        }

        // 4. The customer's OWN earlier unpaid attempt (needs the secret session id AND the same email).
        //    This lets them try again without waiting for the old hold to expire.
        if (previousSessionId) {
            const previous = await Appointment.findOne({
                stripeSessionId: previousSessionId,
                status: 'awaiting_payment',
                paymentStatus: 'unpaid',
                email
            });
            if (previous) await releaseHold(previous);
        }

        // 5. Free this slot if an old unpaid hold has expired
        await releaseExpiredHolds({ date, time });

        // 6. HOLD the slot (the unique index stops double booking)
        // Stripe needs expires_at to be at least 30 min ahead, so add a small buffer
        const holdMinutes = Math.max(paymentConfig.holdMinutes, 30);
        const expiresAtSec = Math.floor(Date.now() / 1000) + holdMinutes * 60 + 60;
        const holdExpiresAt = new Date(expiresAtSec * 1000);

        const appointment = new Appointment({
            name, email, phone, date, time,
            reason,
            message: message || '',
            status: 'awaiting_payment',
            paymentStatus: 'unpaid',
            currency,
            couponCode: promoResult ? promoResult.code : undefined,
            discountAmount: promoResult ? promoResult.discountAmount : 0,
            holdExpiresAt
        });

        try {
            await appointment.save();
        } catch (err) {
            if (err.code === 11000) {
                return res.status(409).json({
                    success: false,
                    message: 'This time slot was just taken. Please choose another time.'
                });
            }
            throw err;
        }

        // 7. Create the embedded Checkout session
        try {
            const session = await stripe.checkout.sessions.create({
                ui_mode: EMBEDDED_UI_MODE,
                mode: 'payment',
                customer_email: email,
                line_items: [{
                    quantity: 1,
                    price_data: {
                        currency,
                        unit_amount: priceCents,
                        product_data: {
                            name: productName,
                            description: `Appointment on ${date} at ${time}`
                        }
                    }
                }],
                ...(promoResult ? { discounts: [{ promotion_code: promoResult.promo.id }] } : {}),
                metadata: {
                    appointmentId: String(appointment._id),
                    referenceId: appointment.referenceId
                },
                payment_intent_data: {
                    metadata: {
                        appointmentId: String(appointment._id),
                        referenceId: appointment.referenceId
                    }
                },
                expires_at: expiresAtSec,
                return_url: `${clientUrl}${returnPath}?session_id={CHECKOUT_SESSION_ID}`
            });

            appointment.stripeSessionId = session.id;
            await appointment.save();

            console.log(`💳 Checkout session created for ${appointment.referenceId} (${date} ${time})`);

            return res.status(201).json({
                success: true,
                clientSecret: session.client_secret,
                sessionId: session.id,
                referenceId: appointment.referenceId,
                amount: {
                    currency,
                    original: priceCents,
                    discount: promoResult ? promoResult.discountAmount : 0,
                    final: promoResult ? promoResult.finalAmount : priceCents
                }
            });
        } catch (stripeErr) {
            // Stripe failed: free the slot immediately
            console.error('❌ Stripe session error:', stripeErr.message);
            await Appointment.deleteOne({ _id: appointment._id });
            return res.status(500).json({ success: false, message: 'Could not start the payment. Please try again.' });
        }
    } catch (error) {
        console.error('❌ create-checkout-session error:', error);
        res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
});

// ============================================
// ROUTE 3: POST /payments/cancel-hold
// Called when the customer closes the payment popup without paying.
// Needs the secret session id that only that customer received.
// ============================================
router.post(
    '/cancel-hold',
    [body('sessionId').trim().matches(SESSION_ID_REGEX).withMessage('Invalid session id')],
    async (req, res) => {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({ success: false, message: errors.array()[0].msg });
            }

            const appointment = await Appointment.findOne({
                stripeSessionId: req.body.sessionId,
                status: 'awaiting_payment',
                paymentStatus: 'unpaid'
            });

            // Nothing to release (already expired, or already paid)
            if (!appointment) {
                return res.json({ success: true, released: false });
            }

            const released = await releaseHold(appointment);
            res.json({ success: true, released });
        } catch (error) {
            console.error('❌ cancel-hold error:', error.message);
            res.status(500).json({ success: false, message: 'Could not release the slot' });
        }
    }
);

// ============================================
// ROUTE 4: GET /payments/session-status?session_id=cs_test_...
// Also the SAFETY NET: if Stripe says the session is paid but the booking
// is still unconfirmed (webhook lost or late), confirm it here.
// Uses the same function as the webhook, so nothing is done twice.
// ============================================
router.get('/session-status', async (req, res) => {
    try {
        const { session_id } = req.query;
        if (!session_id || !SESSION_ID_REGEX.test(session_id)) {
            return res.status(400).json({ success: false, message: 'Invalid session id' });
        }

        const session = await stripe.checkout.sessions.retrieve(session_id);

        // Safety net: only when Stripe itself says the payment is complete and paid
        if (session.status === 'complete' && session.payment_status === 'paid') {
            try {
                await confirmPaymentFromSession(session);
            } catch (confirmErr) {
                console.error('❌ Safety-net confirm failed:', confirmErr.message);
            }
        }

        const appointmentId = session.metadata?.appointmentId;
        const appointment = appointmentId
            ? await Appointment.findById(appointmentId).select('referenceId status paymentStatus date time')
            : await Appointment.findOne({ stripeSessionId: session_id }).select('referenceId status paymentStatus date time');

        res.json({
            success: true,
            data: {
                sessionStatus: session.status,          // open | complete | expired
                paymentStatus: session.payment_status,  // paid | unpaid
                referenceId: appointment?.referenceId || null,
                appointmentStatus: appointment?.status || null,
                date: appointment?.date || null,
                time: appointment?.time || null,
                // CHANGED: a payment that was later (partly) refunded still counts as recorded
                paymentRecorded: ['paid', 'partially_refunded', 'refunded'].includes(appointment?.paymentStatus),
                // true = customer paid but the slot could not be given (needs manual refund)
                paymentIssue: appointment?.paymentStatus === 'refund_needed'
            }
        });
    } catch (error) {
        console.error('❌ session-status error:', error.message);
        res.status(500).json({ success: false, message: 'Could not check payment status' });
    }
});

module.exports = router;