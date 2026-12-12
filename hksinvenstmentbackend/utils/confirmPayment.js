const Appointment = require('../models/AppointmentSchema');
const { sendAdminNotification, sendSubmissionThankYou } = require('../models/emailService');
const { sendRefundAlert } = require('./sendRefundAlert');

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

// Payment arrived but the slot can't be given: flag it for a manual refund
// and email the admin. Only ONE caller can flag it, so only one email is sent.
async function markRefundNeeded(appointmentId, session, reason) {
    const flagged = await Appointment.findOneAndUpdate(
        {
            _id: appointmentId,
            paymentStatus: { $nin: ['paid', 'partially_refunded', 'refund_needed', 'refunded'] } // CHANGED
        },
        { $set: { ...paidFields(session), paymentStatus: 'refund_needed' } },
        { returnDocument: 'after' }
    );

    if (!flagged) {
        console.log('ℹ️ Refund flag skipped (already handled):', appointmentId);
        return null;
    }

    console.error(`🚨 REFUND NEEDED: appointment ${appointmentId}, payment ${session.payment_intent}. Reason: ${reason}`);

    try {
        await sendRefundAlert(flagged, reason);
    } catch (e) {
        console.error('   ❌ Refund alert email failed:', e.message);
    }

    return flagged;
}

// Turns a PAID Stripe session into a confirmed (pending) appointment.
// Safe to call many times and from several places at once:
// only ONE caller can confirm it, and only that caller sends the emails.
// Returns { result: 'confirmed' | 'already_confirmed' | 'refund_needed' | 'not_paid' | 'ignored' }
async function confirmPaymentFromSession(session) {
    const appointmentId = session.metadata?.appointmentId;
    if (!appointmentId) {
        console.log('ℹ️ Confirm: session has no appointmentId in metadata, ignored');
        return { result: 'ignored' };
    }

    // Only a really paid session may confirm a booking
    if (session.payment_status !== 'paid') {
        return { result: 'not_paid' };
    }

    const appointment = await Appointment.findById(appointmentId);
    if (!appointment) {
        console.error('⚠️ Confirm: appointment not found:', appointmentId);
        return { result: 'ignored' };
    }

    // The session must be the one we created for this appointment
    if (appointment.stripeSessionId && appointment.stripeSessionId !== session.id) {
        console.error('⚠️ Confirm: session does not match appointment', appointment.referenceId);
        return { result: 'ignored' };
    }

    // Already handled earlier (webhook or safety net), possibly partly refunded since
    if (['paid', 'partially_refunded'].includes(appointment.paymentStatus)) { // CHANGED
        return { result: 'already_confirmed', appointment };
    }
    if (appointment.paymentStatus === 'refund_needed' || appointment.paymentStatus === 'refunded') {
        return { result: 'refund_needed', appointment };
    }

    // Claim it. Only one caller can succeed, because of the status condition.
    let updated = null;
    try {
        updated = await Appointment.findOneAndUpdate(
            {
                _id: appointmentId,
                paymentStatus: { $nin: ['paid', 'partially_refunded', 'refund_needed', 'refunded'] }, // CHANGED
                status: { $in: ['awaiting_payment', 'expired'] }
            },
            { $set: { ...paidFields(session), status: 'pending' }, $unset: { holdExpiresAt: '' } },
            { returnDocument: 'after' }
        );
    } catch (err) {
        if (err.code === 11000) {
            // The slot was taken by someone else after the hold expired
            await markRefundNeeded(appointmentId, session, 'The slot was taken by someone else after the hold expired');
            return { result: 'refund_needed' };
        }
        throw err;
    }

    if (!updated) {
        // Another caller may have just confirmed it at the same moment
        const latest = await Appointment.findById(appointmentId);
        if (latest && ['paid', 'partially_refunded'].includes(latest.paymentStatus)) { // CHANGED
            return { result: 'already_confirmed', appointment: latest };
        }
        if (latest && latest.paymentStatus === 'refund_needed') {
            return { result: 'refund_needed', appointment: latest };
        }
        await markRefundNeeded(appointmentId, session, `The booking was no longer waiting for payment (status: "${latest?.status}")`);
        return { result: 'refund_needed' };
    }

    console.log(`✅ Payment confirmed for ${updated.referenceId} (${updated.amountPaid} ${updated.currency})`);

    // Emails go out only after payment, and only from the caller that confirmed it.
    // A failed email must never undo a confirmed payment.
    try { await sendAdminNotification(updated); }
    catch (e) { console.error('   ❌ Admin email failed:', e.message); }

    try { await sendSubmissionThankYou(updated); }
    catch (e) { console.error('   ❌ Thank-you email failed:', e.message); }

    return { result: 'confirmed', appointment: updated };
}

module.exports = { confirmPaymentFromSession, paidFields, markRefundNeeded };