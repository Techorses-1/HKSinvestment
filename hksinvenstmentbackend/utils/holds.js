const Appointment = require('../models/AppointmentSchema');
const { stripe } = require('../config/stripe');

// Release ONE unpaid held appointment.
// Returns true if released, false if it was skipped (e.g. payment just completed).
async function releaseHold(appointment) {
    try {
        if (appointment.stripeSessionId) {
            const session = await stripe.checkout.sessions.retrieve(appointment.stripeSessionId);

            // Paid just now: do NOT release, the webhook will confirm it
            if (session.status === 'complete') return false;

            if (session.status === 'open') {
                await stripe.checkout.sessions.expire(appointment.stripeSessionId);
            }
        }

        const result = await Appointment.updateOne(
            { _id: appointment._id, status: 'awaiting_payment' },
            { $set: { status: 'expired' } }
        );
        return result.modifiedCount > 0;
    } catch (err) {
        console.error('   ❌ releaseHold failed:', appointment.referenceId, err.message);
        return false; // try again next time
    }
}

// Release all expired holds (optionally only for one date + time)
async function releaseExpiredHolds(extraFilter = {}) {
    const expired = await Appointment.find({
        status: 'awaiting_payment',
        holdExpiresAt: { $lte: new Date() },
        ...extraFilter
    });

    let released = 0;
    for (const appt of expired) {
        if (await releaseHold(appt)) released++;
    }
    if (released > 0) console.log(`🧹 Released ${released} expired hold(s)`);
    return released;
}

module.exports = { releaseHold, releaseExpiredHolds };