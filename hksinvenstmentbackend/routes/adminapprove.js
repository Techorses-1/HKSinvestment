const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const Appointment = require('../models/AppointmentSchema');
const {
    sendAppointmentConfirmation,
    sendRejectionEmail,
    sendAdminNotification
} = require('../models/emailService');

// Statuses the admin works with. Unpaid holds (awaiting_payment) and
// expired holds are NOT real bookings, so the admin never sees them
// (except paid bookings that need a refund, see the paymentStatus filter).
const VISIBLE_STATUSES = ['pending', 'approved', 'rejected'];
const PAYMENT_STATUSES = ['unpaid', 'paid', 'partially_refunded', 'refund_needed', 'refunded', 'not_required'];

// Helper: Verify admin token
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

// Helper: one format for list + single view (includes payment and refund info)
const formatAppointment = (appt) => ({
    id: appt._id,
    referenceId: appt.referenceId,
    name: appt.name,
    email: appt.email,
    phone: appt.phone,
    date: appt.date,
    time: appt.time,
    timeRange: appt.timeRange,
    reason: appt.reason,
    message: appt.message,
    status: appt.status,
    bookedByAdmin: appt.bookedByAdmin,
    createdAt: appt.createdAt,
    reviewedBy: appt.reviewedBy,
    reviewedAt: appt.reviewedAt,
    // payment info (amounts are in cents)
    paymentStatus: appt.paymentStatus,
    amountPaid: appt.amountPaid,
    discountAmount: appt.discountAmount,
    currency: appt.currency,
    couponCode: appt.couponCode,
    paidAt: appt.paidAt,
    stripePaymentIntentId: appt.stripePaymentIntentId,
    // refund info (amounts are in cents)
    amountRefunded: appt.amountRefunded || 0,
    remainingRefundable: Math.max(0, (appt.amountPaid || 0) - (appt.amountRefunded || 0)),
    refunds: (appt.refunds || []).map((r) => ({
        id: r._id,
        stripeRefundId: r.stripeRefundId,
        amount: r.amount,
        currency: r.currency,
        status: r.status,
        reason: r.reason,
        source: r.source,
        refundedBy: r.refundedBy,
        createdAt: r.createdAt
    }))
});

// ============================================
// ROUTE 1: GET /appointments - Get all appointments (with filters)
// URL: /admin/appointments?status=pending&date=2026-02-27
//      /admin/appointments?paymentStatus=refund_needed
// ============================================
router.get('/appointments', verifyAdmin, async (req, res) => {
    try {
        const {
            status,
            paymentStatus,
            date,
            startDate,
            endDate,
            search,
            page = 1,
            limit = 50
        } = req.query;

        let filter = {};

        // Filter by payment status (only known values).
        // This also shows paid bookings whose appointment status is "expired".
        if (paymentStatus && PAYMENT_STATUSES.includes(paymentStatus)) {
            filter.paymentStatus = paymentStatus;
        }

        // Filter by status (default: hide unpaid holds and expired holds)
        if (status) {
            filter.status = status;
        } else if (!filter.paymentStatus) {
            filter.status = { $in: VISIBLE_STATUSES };
        }

        // Filter by single date
        if (date) {
            filter.date = date;
        }

        // Filter by date range
        if (startDate && endDate) {
            filter.date = { $gte: startDate, $lte: endDate };
        }

        // Search by name, email, or phone
        if (search) {
            filter.$or = [
                { name: { $regex: search, $options: 'i' } },
                { email: { $regex: search, $options: 'i' } },
                { phone: { $regex: search, $options: 'i' } },
                { referenceId: { $regex: search, $options: 'i' } }
            ];
        }

        // Pagination
        const skip = (parseInt(page) - 1) * parseInt(limit);

        // Get total count for pagination
        const total = await Appointment.countDocuments(filter);

        // Get appointments with sorting (newest first)
        const appointments = await Appointment.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(parseInt(limit))
            .select('-__v');

        // Format data for frontend
        const formattedAppointments = appointments.map(formatAppointment);

        // Get statistics for filters (real bookings only)
        const stats = {
            total: await Appointment.countDocuments({ status: { $in: VISIBLE_STATUSES } }),
            pending: await Appointment.countDocuments({ status: 'pending' }),
            approved: await Appointment.countDocuments({ status: 'approved' }),
            rejected: await Appointment.countDocuments({ status: 'rejected' }),
            // paid but no slot available: admin must refund these manually in Stripe
            refundNeeded: await Appointment.countDocuments({ paymentStatus: 'refund_needed' })
        };

        res.json({
            success: true,
            data: formattedAppointments,
            stats,
            pagination: {
                total,
                page: parseInt(page),
                limit: parseInt(limit),
                pages: Math.ceil(total / parseInt(limit))
            }
        });

    } catch (error) {
        console.error('Error fetching appointments:', error);
        res.status(500).json({
            success: false,
            message: 'Error fetching appointments'
        });
    }
});

// ============================================
// ROUTE 2: PATCH /appointments/:id/approve - Approve appointment
// URL: /admin/appointments/123abc/approve
// ============================================
router.patch('/appointments/:id/approve', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { notes } = req.body;

        // Find appointment
        const appointment = await Appointment.findById(id);

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found'
            });
        }

        // Unpaid or expired holds are not real bookings
        if (['awaiting_payment', 'expired'].includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: 'This booking has not been paid, so it cannot be approved'
            });
        }

        // Check if already approved
        if (appointment.status === 'approved') {
            return res.status(400).json({
                success: false,
                message: 'Appointment is already approved'
            });
        }

        // Check if rejected (can't approve rejected)
        if (appointment.status === 'rejected') {
            return res.status(400).json({
                success: false,
                message: 'Cannot approve a rejected appointment'
            });
        }

        // Update status to approved
        appointment.status = 'approved';
        appointment.reviewedBy = req.admin.email || req.admin.id;
        appointment.reviewedAt = new Date();
        await appointment.save();

        console.log(`✅ Appointment ${appointment.referenceId} approved by admin`);

        // Send confirmation email to user (only if not booked by admin)
        if (!appointment.bookedByAdmin) {
            try {
                await sendAppointmentConfirmation(appointment);
                console.log(`   Confirmation email sent to ${appointment.email}`);
            } catch (emailError) {
                console.error('   Error sending confirmation email:', emailError);
                // Don't fail the request if email fails
            }
        }

        res.json({
            success: true,
            message: 'Appointment approved successfully',
            data: {
                id: appointment._id,
                referenceId: appointment.referenceId,
                name: appointment.name,
                email: appointment.email,
                date: appointment.date,
                time: appointment.time,
                status: appointment.status
            }
        });

    } catch (error) {
        console.error('Error approving appointment:', error);
        res.status(500).json({
            success: false,
            message: 'Error approving appointment'
        });
    }
});

// ============================================
// ROUTE 3: PATCH /appointments/:id/reject - Reject appointment
// URL: /admin/appointments/123abc/reject
// NOTE: payment is NOT refunded automatically. The rejection email tells a paid
// customer that a refund will follow; the refund itself is issued from the
// refund page (/admin/refunds).
// ============================================
router.patch('/appointments/:id/reject', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;

        // Find appointment
        const appointment = await Appointment.findById(id);

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found'
            });
        }

        // Unpaid or expired holds are not real bookings
        if (['awaiting_payment', 'expired'].includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: 'This booking has not been paid, so it cannot be rejected'
            });
        }

        // Check if already rejected
        if (appointment.status === 'rejected') {
            return res.status(400).json({
                success: false,
                message: 'Appointment is already rejected'
            });
        }

        // Check if approved (can't reject approved)
        if (appointment.status === 'approved') {
            return res.status(400).json({
                success: false,
                message: 'Cannot reject an approved appointment'
            });
        }

        // Update status to rejected
        appointment.status = 'rejected';
        appointment.reviewedBy = req.admin.email || req.admin.id;
        appointment.reviewedAt = new Date();

        // Add rejection reason to message if provided
        if (reason) {
            appointment.message = appointment.message
                ? `${appointment.message}\n\nRejection Reason: ${reason}`
                : `Rejection Reason: ${reason}`;
        }

        await appointment.save();

        console.log(`❌ Appointment ${appointment.referenceId} rejected by admin`);

        // Send rejection email to user (only if not booked by admin)
        // The email mentions the refund only when the booking was paid online
        if (!appointment.bookedByAdmin) {
            try {
                await sendRejectionEmail(appointment);
                console.log(`   Rejection email sent to ${appointment.email}`);
            } catch (emailError) {
                console.error('   Error sending rejection email:', emailError);
                // Don't fail the request if email fails
            }
        }

        res.json({
            success: true,
            message: 'Appointment rejected successfully',
            data: {
                id: appointment._id,
                referenceId: appointment.referenceId,
                name: appointment.name,
                email: appointment.email,
                date: appointment.date,
                time: appointment.time,
                status: appointment.status,
                paymentStatus: appointment.paymentStatus,
                remainingRefundable: Math.max(0, (appointment.amountPaid || 0) - (appointment.amountRefunded || 0))
            }
        });

    } catch (error) {
        console.error('Error rejecting appointment:', error);
        res.status(500).json({
            success: false,
            message: 'Error rejecting appointment'
        });
    }
});

// ============================================
// ROUTE 4: GET /appointments/:id - Get single appointment details
// URL: /admin/appointments/123abc
// ============================================
router.get('/appointments/:id', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        const appointment = await Appointment.findById(id).select('-__v');

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found'
            });
        }

        res.json({
            success: true,
            data: formatAppointment(appointment)
        });

    } catch (error) {
        console.error('Error fetching appointment:', error);
        res.status(500).json({
            success: false,
            message: 'Error fetching appointment'
        });
    }
});

// ============================================
// ROUTE 5: GET /stats - Get appointment statistics
// URL: /admin/stats
// ============================================
router.get('/stats', verifyAdmin, async (req, res) => {
    try {
        const today = new Date();
        const todayStr = today.toISOString().split('T')[0];

        // Get counts by status
        const pending = await Appointment.countDocuments({ status: 'pending' });
        const approved = await Appointment.countDocuments({ status: 'approved' });
        const rejected = await Appointment.countDocuments({ status: 'rejected' });
        const total = pending + approved + rejected;

        // Today's appointments
        const todayAppointments = await Appointment.countDocuments({
            date: todayStr,
            status: { $in: ['pending', 'approved'] }
        });

        // Upcoming appointments (future dates)
        const upcoming = await Appointment.countDocuments({
            date: { $gt: todayStr },
            status: { $in: ['pending', 'approved'] }
        });

        // Recent appointments (last 7 days, real bookings only)
        const lastWeek = new Date(today);
        lastWeek.setDate(lastWeek.getDate() - 7);

        const recent = await Appointment.countDocuments({
            createdAt: { $gte: lastWeek },
            status: { $in: VISIBLE_STATUSES }
        });

        const refundNeeded = await Appointment.countDocuments({ paymentStatus: 'refund_needed' });

        res.json({
            success: true,
            data: {
                total,
                pending,
                approved,
                rejected,
                today: todayAppointments,
                upcoming,
                recent,
                refundNeeded
            }
        });

    } catch (error) {
        console.error('Error getting stats:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting statistics'
        });
    }
});

// ============================================
// ROUTE 6: DELETE /appointments/:id - Delete appointment (admin only)
// URL: /admin/appointments/123abc
// ============================================
router.delete('/appointments/:id', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        const appointment = await Appointment.findByIdAndDelete(id);

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found'
            });
        }

        console.log(`🗑️ Appointment ${appointment.referenceId} deleted by admin`);

        res.json({
            success: true,
            message: 'Appointment deleted successfully'
        });

    } catch (error) {
        console.error('Error deleting appointment:', error);
        res.status(500).json({
            success: false,
            message: 'Error deleting appointment'
        });
    }
});

module.exports = router;