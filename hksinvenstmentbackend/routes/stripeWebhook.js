const express = require('express');
const router = express.Router();
const { stripe } = require('../config/stripe');
const Appointment = require('../models/AppointmentSchema');
const { sendAdminNotification, sendSubmissionThankYou } = require('../models/emailService');

// Payment details copied from the Stripe session
function paidFields(session) {
    return {
        paymentStatus: 'paid',
        stripePaymentIntentId:
            typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
        amountPaid: session.amount_total ?? 0,                       // cents, after discount
        discountAmount: session.total_details?.amount_discount ?? 0,
        currency: session.currency,
        paidAt: new Date()
    };
}

// Payment arrived but the slot can't be given: flag for manual refund
async function markRefundNeeded(appointmentId, session, reason) {
    await Appointment.updateOne(
        { _id: appointmentId },
        { $set: { ...paidFields(session), paymentStatus: 'refund_needed' } }
    );
    console.error(`🚨 REFUND NEEDED: appointment ${appointmentId}, payment ${session.payment_intent}. Reason: ${reason}`);
}

// Payment succeeded: confirm the appointment (safe to run twice)
async function confirmPayment(session) {
    const appointmentId = session.metadata?.appointmentId;
    if (!appointmentId) {
        console.log('ℹ️ Webhook: session has no appointmentId in metadata, ignored');
        return;
    }

    const appointment = await Appointment.findById(appointmentId);
    if (!appointment) {
        console.error('⚠️ Webhook: appointment not found:', appointmentId);
        return;
    }

    // Stripe can send the same event more than once
    if (appointment.paymentStatus === 'paid') {
        console.log('ℹ️ Webhook: already processed', appointment.referenceId);
        return;
    }

    let updated = null;
    try {
        // Works for awaiting_payment, and also for "expired" if the slot is still free
        updated = await Appointment.findOneAndUpdate(
            { _id: appointmentId, status: { $in: ['awaiting_payment', 'expired'] } },
            { $set: { ...paidFields(session), status: 'pending' }, $unset: { holdExpiresAt: '' } },
            { new: true }
        );
    } catch (err) {
        if (err.code === 11000) {
            await markRefundNeeded(appointmentId, session, 'slot was taken by someone else after the hold expired');
            return;
        }
        throw err;
    }

    if (!updated) {
        await markRefundNeeded(appointmentId, session, `appointment status was "${appointment.status}"`);
        return;
    }

    console.log(`✅ Payment confirmed for ${updated.referenceId} (${updated.amountPaid} ${updated.currency})`);

    // Emails only after payment. A failed email must not fail the webhook.
    try { await sendAdminNotification(updated); }
    catch (e) { console.error('   ❌ Admin email failed:', e.message); }

    try { await sendSubmissionThankYou(updated); }
    catch (e) { console.error('   ❌ Thank-you email failed:', e.message); }
}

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
        const session = event.data.object;

        switch (event.type) {
            case 'checkout.session.completed':
                if (session.payment_status === 'paid') await confirmPayment(session);
                break;
            case 'checkout.session.async_payment_succeeded':
                await confirmPayment(session);
                break;
            case 'checkout.session.expired':
            case 'checkout.session.async_payment_failed':
                await releaseSlot(session);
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