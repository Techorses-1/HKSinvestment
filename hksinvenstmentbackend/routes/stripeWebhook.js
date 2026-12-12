const express = require('express');
const router = express.Router();
const { stripe } = require('../config/stripe');
const Appointment = require('../models/AppointmentSchema');
const { confirmPaymentFromSession } = require('../utils/confirmPayment');
const { syncRefundsForPaymentIntent } = require('../utils/refunds');

// Session expired or payment failed: release the slot
async function releaseSlot(session) {
    const appointmentId = session.metadata?.appointmentId;
    if (!appointmentId) return;

    const result = await Appointment.updateOne(
        { _id: appointmentId, status: 'awaiting_payment' },
        { $set: { status: 'expired' } }
    );
    if (result.modifiedCount > 0) console.log('🧹 Slot released for appointment', appointmentId);
}

// Refund and charge events both carry the Stripe payment id
function getPaymentIntentId(object) {
    if (!object) return null;
    return typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent?.id || null;
}

// POST /stripe/webhook  (needs the RAW body to verify the signature)
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
        console.error('❌ STRIPE_WEBHOOK_SECRET is missing in .env');
        return res.status(500).send('Webhook secret not configured');
    }

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
    } catch (err) {
        console.error('❌ Webhook signature check failed:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        const object = event.data.object;

        switch (event.type) {
            case 'checkout.session.completed':
                if (object.payment_status === 'paid') await confirmPaymentFromSession(object);
                break;
            case 'checkout.session.async_payment_succeeded':
                await confirmPaymentFromSession(object);
                break;
            case 'checkout.session.expired':
            case 'checkout.session.async_payment_failed':
                await releaseSlot(object);
                break;

            // Refunds (made here or by hand in the Stripe dashboard)
            case 'refund.created':
            case 'refund.updated':
            case 'refund.failed':
            case 'charge.refunded':
                await syncRefundsForPaymentIntent(getPaymentIntentId(object));
                break;

            default:
                break; // other events are ignored
        }

        res.json({ received: true });
    } catch (err) {
        console.error('❌ Webhook handler error:', err);
        res.status(500).send('Webhook handler failed'); // Stripe will retry
    }
});

module.exports = router;