const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { body, param, validationResult } = require('express-validator');
const Appointment = require('../models/AppointmentSchema');
const {
    RefundError,
    REFUNDABLE_PAYMENT_STATUSES,
    getRemaining,
    issueRefund,
    syncRefundsFromStripe
} = require('../utils/refunds');

// Bookings that are not an active appointment (rejected, or the slot was lost)
const NOT_ACTIVE_STATUSES = ['rejected', 'expired', 'awaiting_payment'];
// "Something is still left to refund"
const REMAINING_EXPR = { $gt: ['$amountPaid', { $ifNull: ['$amountRefunded', 0] }] };

// Helper: Verify admin token (same check as adminapprove.js)
const verifyAdmin = (req, res, next) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];

        if (!token) {
            return res.status(401).json({
                success: false,
                message: 'Access denied. No token provided.'
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        if (!decoded) {
            return res.status(401).json({
                success: false,
                message: 'Invalid or expired token'
            });
        }

        req.admin = decoded;
        next();
    } catch (error) {
        return res.status(401).json({
            success: false,
            message: 'Invalid or expired token'
        });
    }
};

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildSearchFilter = (search) => {
    if (!search) return null;
    const rx = new RegExp(escapeRegex(String(search).slice(0, 100)), 'i');
    return { $or: [{ name: rx }, { email: rx }, { phone: rx }, { referenceId: rx }] };
};

// One format for every list item
const formatItem = (appt) => {
    const remaining = getRemaining(appt);
    const canRefund =
        REFUNDABLE_PAYMENT_STATUSES.includes(appt.paymentStatus) &&
        remaining > 0 &&
        !!appt.stripePaymentIntentId &&
        (appt.status !== 'pending' || appt.paymentStatus === 'refund_needed');

    return {
        id: appt._id,
        referenceId: appt.referenceId,
        name: appt.name,
        email: appt.email,
        phone: appt.phone,
        date: appt.date,
        time: appt.time,
        status: appt.status,
        reviewedBy: appt.reviewedBy,
        reviewedAt: appt.reviewedAt,
        paymentStatus: appt.paymentStatus,
        currency: appt.currency,
        couponCode: appt.couponCode,
        paidAt: appt.paidAt,
        amountPaid: appt.amountPaid || 0,
        amountRefunded: appt.amountRefunded || 0,
        remaining,                       // cents that can still be refunded
        canRefund,
        stripePaymentIntentId: appt.stripePaymentIntentId,
        refunds: (appt.refunds || []).map((r) => ({
            id: r._id,
            stripeRefundId: r.stripeRefundId,
            amount: r.amount,
            currency: r.currency,
            status: r.status,
            reason: r.reason,
            source: r.source,
            refundedBy: r.refundedBy,
            failureReason: r.failureReason,
            createdAt: r.createdAt
        }))
    };
};

const sendList = async (req, res, filter, sort) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, items] = await Promise.all([
        Appointment.countDocuments(filter),
        Appointment.find(filter).sort(sort).skip(skip).limit(limit).lean()
    ]);

    res.json({
        success: true,
        data: items.map(formatItem),
        pagination: { total, page, limit, pages: Math.ceil(total / limit) }
    });
};

// ============================================
// GET /admin/refunds/summary - numbers for the tab badges
// ============================================
router.get('/summary', verifyAdmin, async (req, res) => {
    try {
        const [toRefund, approvedTotal, approvedRefundable] = await Promise.all([
            Appointment.countDocuments({
                status: { $in: NOT_ACTIVE_STATUSES },
                paymentStatus: { $in: REFUNDABLE_PAYMENT_STATUSES },
                $expr: REMAINING_EXPR
            }),
            Appointment.countDocuments({ status: 'approved' }),
            Appointment.countDocuments({
                status: 'approved',
                paymentStatus: { $in: REFUNDABLE_PAYMENT_STATUSES },
                $expr: REMAINING_EXPR
            })
        ]);

        res.json({ success: true, data: { toRefund, approvedTotal, approvedRefundable } });
    } catch (error) {
        console.error('❌ refunds summary error:', error);
        res.status(500).json({ success: false, message: 'Error loading refund summary' });
    }
});

// ============================================
// GET /admin/refunds/to-refund - rejected (or slot lost) bookings that were paid
// ?view=needed (default: something left to refund) | all (also fully refunded)
// ============================================
router.get('/to-refund', verifyAdmin, async (req, res) => {
    try {
        const view = req.query.view === 'all' ? 'all' : 'needed';
        const and = [{ status: { $in: NOT_ACTIVE_STATUSES } }];

        if (view === 'needed') {
            and.push({ paymentStatus: { $in: REFUNDABLE_PAYMENT_STATUSES } });
            and.push({ $expr: REMAINING_EXPR });
        } else {
            and.push({ paymentStatus: { $in: [...REFUNDABLE_PAYMENT_STATUSES, 'refunded'] } });
        }

        const search = buildSearchFilter(req.query.search);
        if (search) and.push(search);

        await sendList(req, res, { $and: and }, { createdAt: -1 });
    } catch (error) {
        console.error('❌ to-refund list error:', error);
        res.status(500).json({ success: false, message: 'Error loading bookings' });
    }
});

// ============================================
// GET /admin/refunds/approved - all approved bookings
// ?paid=1 shows only bookings that were paid online
// ============================================
router.get('/approved', verifyAdmin, async (req, res) => {
    try {
        const and = [{ status: 'approved' }];

        if (req.query.paid === '1') {
            and.push({ paymentStatus: { $in: [...REFUNDABLE_PAYMENT_STATUSES, 'refunded'] } });
        }

        const search = buildSearchFilter(req.query.search);
        if (search) and.push(search);

        await sendList(req, res, { $and: and }, { date: -1, time: -1 });
    } catch (error) {
        console.error('❌ approved list error:', error);
        res.status(500).json({ success: false, message: 'Error loading bookings' });
    }
});

// ============================================
// POST /admin/refunds/:id/issue  { amountCents, reason }
// ============================================
router.post(
    '/:id/issue',
    verifyAdmin,
    [
        param('id').isMongoId().withMessage('Invalid booking id'),
        body('amountCents').isInt({ min: 1 }).withMessage('Enter a valid refund amount').toInt(),
        body('reason').trim().isLength({ min: 3, max: 300 }).withMessage('Please enter a reason (3 to 300 characters)')
    ],
    async (req, res) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, message: errors.array()[0].msg });
        }

        try {
            const adminId = req.admin.email || req.admin.id || 'admin';

            const result = await issueRefund({
                appointmentId: req.params.id,
                amountCents: req.body.amountCents,
                reason: req.body.reason,
                adminId
            });

            console.log(`💸 Refund ${result.stripeRefund.id} (${result.stripeRefund.amount}) issued by ${adminId}`);

            res.json({
                success: true,
                message: 'Refund issued successfully',
                data: formatItem(result.appointment),
                refund: {
                    id: result.stripeRefund.id,
                    status: result.stripeRefund.status,
                    amount: result.stripeRefund.amount
                }
            });
        } catch (error) {
            if (error instanceof RefundError) {
                return res.status(error.httpStatus).json({
                    success: false,
                    message: error.message,
                    unclear: !!error.unclear
                });
            }
            console.error('❌ issue refund error:', error);
            res.status(500).json({
                success: false,
                message: 'Could not issue the refund. Please check the booking and try again.'
            });
        }
    }
);

// ============================================
// POST /admin/refunds/:id/sync - compare our records with Stripe
// ============================================
router.post(
    '/:id/sync',
    verifyAdmin,
    [param('id').isMongoId().withMessage('Invalid booking id')],
    async (req, res) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, message: errors.array()[0].msg });
        }

        try {
            const result = await syncRefundsFromStripe(req.params.id);
            res.json({ success: true, message: 'Checked with Stripe', data: formatItem(result.appointment) });
        } catch (error) {
            if (error instanceof RefundError) {
                return res.status(error.httpStatus).json({ success: false, message: error.message });
            }
            console.error('❌ refund sync error:', error);
            res.status(500).json({ success: false, message: 'Could not check with Stripe. Please try again.' });
        }
    }
);

module.exports = router;