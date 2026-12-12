const mongoose = require('mongoose');
const { stripe } = require('../config/stripe');
const Appointment = require('../models/AppointmentSchema');
const { sendRefundIssuedEmail } = require('./sendRefundIssuedEmail');

// Payment states that can still be refunded
const REFUNDABLE_PAYMENT_STATUSES = ['paid', 'partially_refunded', 'refund_needed'];

// Refund states that count as "money already given back or on its way"
const RESERVING_STATUSES = ['pending', 'requires_action', 'succeeded'];

// Stripe errors that clearly mean "the refund was NOT created"
const DEFINITIVE_STRIPE_ERRORS = [
    'StripeInvalidRequestError',
    'StripeCardError',
    'StripeAuthenticationError',
    'StripePermissionError',
    'StripeRateLimitError',
    'StripeIdempotencyError',
    'invalid_request_error',
    'card_error',
    'authentication_error',
    'rate_limit_error',
    'idempotency_error'
];

class RefundError extends Error {
    constructor(message, httpStatus = 400, extra = {}) {
        super(message);
        this.name = 'RefundError';
        this.httpStatus = httpStatus;
        Object.assign(this, extra);
    }
}

const formatCents = (cents, currency) =>
    `${((cents || 0) / 100).toFixed(2)} ${String(currency || '').toUpperCase()}`.trim();

// Total of refunds that count (pending + succeeded)
const sumReserved = (refunds = []) =>
    refunds
        .filter((r) => RESERVING_STATUSES.includes(r.status))
        .reduce((sum, r) => sum + (r.amount || 0), 0);

// How much can still be refunded (in cents)
const getRemaining = (appointment) =>
    Math.max(0, (appointment.amountPaid || 0) - sumReserved(appointment.refunds || []));

function derivePaymentStatus(current, amountPaid, totalRefunded) {
    if (amountPaid > 0 && totalRefunded >= amountPaid) return 'refunded';
    if (totalRefunded > 0) return 'partially_refunded';
    return current === 'refund_needed' ? 'refund_needed' : 'paid';
}

// Throws if this booking cannot be refunded right now
function assertRefundable(doc) {
    if (!REFUNDABLE_PAYMENT_STATUSES.includes(doc.paymentStatus)) {
        throw new RefundError('This booking has no payment that can be refunded.');
    }
    if (!doc.stripePaymentIntentId) {
        throw new RefundError('The Stripe payment ID is missing, so this payment cannot be refunded here. Refund it in the Stripe dashboard.');
    }
    if (!(doc.amountPaid > 0)) {
        throw new RefundError('Nothing was paid for this booking.');
    }
    if (doc.status === 'pending' && doc.paymentStatus !== 'refund_needed') {
        throw new RefundError('This booking is still pending. Approve or reject it first.');
    }
}

// Safe update of the refund data.
// Reads the booking, lets "mutate" change the refunds list, then saves it ONLY if nobody
// else changed the booking in between (otherwise it reads again and retries).
// mutate(refunds, doc) returns { refunds } to save, or null for "nothing to change".
async function updateRefunds(appointmentId, mutate) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const doc = await Appointment.findById(appointmentId).lean();
        if (!doc) throw new RefundError('Booking not found', 404);

        const refunds = (doc.refunds || []).map((r) => ({ ...r }));
        const outcome = mutate(refunds, doc);
        if (!outcome) return { changed: false, appointment: doc };

        const total = sumReserved(outcome.refunds);
        const paymentStatus = derivePaymentStatus(doc.paymentStatus, doc.amountPaid, total);
        const revFilter = (doc.refundRev === undefined || doc.refundRev === null)
            ? { refundRev: { $exists: false } }
            : { refundRev: doc.refundRev };

        const updated = await Appointment.findOneAndUpdate(
            { _id: doc._id, ...revFilter },
            {
                $set: { refunds: outcome.refunds, amountRefunded: total, paymentStatus },
                $inc: { refundRev: 1 }
            },
            { returnDocument: 'after' }
        ).lean();

        if (updated) return { changed: true, appointment: updated };
        // Someone changed the booking at the same moment: read again and retry
    }
    throw new RefundError('This booking was changed at the same moment. Please try again.', 409);
}

// Sends the "refund issued" email once per refund
async function sendRefundEmails(appointmentId) {
    const appt = await Appointment.findById(appointmentId).lean();
    if (!appt) return;

    for (const entry of appt.refunds || []) {
        if (entry.emailSent) continue;
        if (!RESERVING_STATUSES.includes(entry.status)) continue;

        // Claim it. Only one caller can succeed, so the email is sent once.
        const claim = await Appointment.updateOne(
            { _id: appt._id, refunds: { $elemMatch: { _id: entry._id, emailSent: { $ne: true } } } },
            { $set: { 'refunds.$.emailSent': true }, $inc: { refundRev: 1 } }
        );
        if (claim.modifiedCount !== 1) continue;

        try {
            await sendRefundIssuedEmail(appt, entry);
        } catch (err) {
            console.error('   ❌ Refund email failed:', err.message);
            // let a later check try again
            await Appointment.updateOne(
                { _id: appt._id, 'refunds._id': entry._id },
                { $set: { 'refunds.$.emailSent': false }, $inc: { refundRev: 1 } }
            );
        }
    }
}

// Makes our records match what Stripe says (Stripe is the source of truth).
// Also picks up refunds made by hand in the Stripe dashboard.
async function syncRefundsFromStripe(appointmentId, { extraRefunds = [] } = {}) {
    const appt = await Appointment.findById(appointmentId).select('stripePaymentIntentId').lean();
    if (!appt || !appt.stripePaymentIntentId) {
        throw new RefundError('Booking or payment not found', 404);
    }

    const listed = await stripe.refunds.list({ payment_intent: appt.stripePaymentIntentId, limit: 100 });

    const byId = new Map();
    [...listed.data, ...extraRefunds].forEach((r) => byId.set(r.id, r));
    const stripeRefunds = Array.from(byId.values());

    const result = await updateRefunds(appointmentId, (refunds) => {
        let changed = false;

        for (const r of stripeRefunds) {
            const localId = r.metadata && r.metadata.localRefundId;
            const entry =
                refunds.find((e) => e.stripeRefundId === r.id) ||
                (localId ? refunds.find((e) => String(e._id) === String(localId)) : null);

            if (entry) {
                if (entry.stripeRefundId !== r.id) { entry.stripeRefundId = r.id; changed = true; }
                if (entry.status !== r.status) { entry.status = r.status; changed = true; }
                if (entry.amount !== r.amount) { entry.amount = r.amount; changed = true; }
                if (r.failure_reason && entry.failureReason !== r.failure_reason) {
                    entry.failureReason = r.failure_reason;
                    changed = true;
                }
            } else {
                // A refund we don't know yet (made in the Stripe dashboard)
                refunds.push({
                    _id: new mongoose.Types.ObjectId(),
                    stripeRefundId: r.id,
                    amount: r.amount,
                    currency: r.currency,
                    reason: (r.metadata && r.metadata.adminReason) || 'Refund made in the Stripe dashboard',
                    source: (r.metadata && r.metadata.source === 'admin_panel') ? 'admin_panel' : 'stripe_dashboard',
                    refundedBy: (r.metadata && r.metadata.refundedBy) || undefined,
                    status: r.status,
                    failureReason: r.failure_reason || undefined,
                    emailSent: false,
                    createdAt: r.created ? new Date(r.created * 1000) : new Date()
                });
                changed = true;
            }
        }

        // A reserved refund that Stripe never created (older than 10 minutes): release it
        const now = Date.now();
        for (const e of refunds) {
            if (e.status === 'pending' && !e.stripeRefundId &&
                now - new Date(e.createdAt).getTime() > 10 * 60 * 1000) {
                e.status = 'failed';
                e.failureReason = 'No matching refund found in Stripe';
                changed = true;
            }
        }

        return changed ? { refunds } : null;
    });

    await sendRefundEmails(appointmentId);
    return result;
}

// Used by the webhook: find the booking by its Stripe payment and sync it
async function syncRefundsForPaymentIntent(paymentIntentId) {
    if (!paymentIntentId) return null;

    const appt = await Appointment.findOne({ stripePaymentIntentId: paymentIntentId }).select('_id').lean();
    if (!appt) {
        console.log('ℹ️ Refund event for an unknown payment, ignored');
        return null;
    }
    return syncRefundsFromStripe(appt._id);
}

// Issues a refund from the admin panel
async function issueRefund({ appointmentId, amountCents, reason, adminId }) {
    if (!Number.isInteger(amountCents) || amountCents < 1) {
        throw new RefundError('Enter a valid refund amount.');
    }
    const cleanReason = String(reason || '').trim().slice(0, 300);
    if (cleanReason.length < 3) {
        throw new RefundError('Please enter a reason for the refund.');
    }

    const localId = new mongoose.Types.ObjectId();
    let snapshot = null;

    // STEP 1: reserve the amount in our database BEFORE asking Stripe
    await updateRefunds(appointmentId, (refunds, doc) => {
        assertRefundable(doc);

        const remaining = (doc.amountPaid || 0) - sumReserved(refunds);
        if (amountCents > remaining) {
            throw new RefundError(
                remaining > 0
                    ? `Only ${formatCents(remaining, doc.currency)} is left to refund for this booking.`
                    : 'This booking has already been refunded in full.'
            );
        }

        snapshot = {
            paymentIntentId: doc.stripePaymentIntentId,
            currency: doc.currency,
            referenceId: doc.referenceId
        };

        refunds.push({
            _id: localId,
            amount: amountCents,
            currency: doc.currency,
            reason: cleanReason,
            source: 'admin_panel',
            refundedBy: String(adminId || 'admin'),
            status: 'pending',
            emailSent: false,
            createdAt: new Date()
        });
        return { refunds };
    });

    // STEP 2: ask Stripe (the idempotency key stops a duplicate refund on retry)
    let stripeRefund;
    try {
        stripeRefund = await stripe.refunds.create(
            {
                payment_intent: snapshot.paymentIntentId,
                amount: amountCents,
                metadata: {
                    appointmentId: String(appointmentId),
                    localRefundId: String(localId),
                    referenceId: snapshot.referenceId,
                    source: 'admin_panel',
                    refundedBy: String(adminId || 'admin').slice(0, 100),
                    adminReason: cleanReason.slice(0, 400)
                }
            },
            { idempotencyKey: `hks_refund_${localId}` }
        );
    } catch (err) {
        console.error('❌ Stripe refund error:', err.type || '', err.message);

        const definitive = [err.type, err.rawType].some((t) => DEFINITIVE_STRIPE_ERRORS.includes(t));

        if (definitive) {
            // Stripe clearly refused: release the reserved amount
            await updateRefunds(appointmentId, (refunds) => {
                const entry = refunds.find((r) => String(r._id) === String(localId));
                if (!entry || entry.stripeRefundId) return null;
                entry.status = 'failed';
                entry.failureReason = String(err.message || 'Stripe rejected the refund').slice(0, 300);
                return { refunds };
            });
            throw new RefundError(`Stripe could not issue this refund: ${err.message}`, 502);
        }

        // Unclear result (timeout, connection): keep the amount reserved
        throw new RefundError(
            'Stripe did not answer in time. The refund may or may not have been created. Please click "Check status" in a minute before trying again.',
            502,
            { unclear: true }
        );
    }

    // STEP 3: record what Stripe answered (and send the customer email)
    const result = await syncRefundsFromStripe(appointmentId, { extraRefunds: [stripeRefund] });
    return { stripeRefund, appointment: result.appointment };
}

module.exports = {
    RefundError,
    REFUNDABLE_PAYMENT_STATUSES,
    RESERVING_STATUSES,
    sumReserved,
    getRemaining,
    issueRefund,
    syncRefundsFromStripe,
    syncRefundsForPaymentIntent
};