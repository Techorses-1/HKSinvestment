const express = require('express');
const router = express.Router();
const { DailySchedule, ALL_TIME_SLOTS } = require('../models/DailySchedule');
const Appointment = require('../models/AppointmentSchema');

// A slot counts as taken when:
//  - the appointment is pending or approved (paid), OR
//  - the appointment is awaiting payment AND its hold has not expired yet
const activeSlotFilter = () => ({
    $or: [
        { status: { $in: ['pending', 'approved'] } },
        { status: 'awaiting_payment', holdExpiresAt: { $gt: new Date() } }
    ]
});

// ============================================
// ROUTE 1: GET /slots/:date - Get available slots (PUBLIC)
// URL: /appointments/slots/2026-02-27
// ============================================
router.get('/slots/:date', async (req, res) => {
    try {
        const { date } = req.params;

        if (!date) {
            return res.status(400).json({
                success: false,
                message: 'Date is required'
            });
        }

        // Validate date format
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({
                success: false,
                message: 'Date must be in YYYY-MM-DD format'
            });
        }

        console.log('📅 Fetching slots for date:', date);

        // 1. Check if there's a custom schedule from admin
        const schedule = await DailySchedule.findOne({ date: date });

        // 2. Get all taken slots for this date (paid bookings + slots being paid for right now)
        const activeAppointments = await Appointment.find({
            date: date,
            ...activeSlotFilter()
        }).select('time status');

        const bookedSlots = activeAppointments.map(app => app.time);

        // 3. Determine available slots based on schedule
        let availableSlots = [];
        let isOff = false;
        let scheduleType = 'default';

        if (schedule) {
            if (schedule.isOff) {
                // Admin marked this day as OFF
                isOff = true;
                availableSlots = [];
                scheduleType = 'off';
                console.log('   📍 Day is OFF (custom schedule)');
            } else {
                // Use admin's custom slots
                availableSlots = schedule.customSlots.filter(slot => !bookedSlots.includes(slot));
                scheduleType = 'custom';
                console.log(`   📍 Using custom schedule with ${schedule.customSlots.length} slots`);
            }
        } else {
            // No custom schedule - use default 10:00 to 18:00 slots
            const defaultSlots = ALL_TIME_SLOTS.filter(slot => {
                const hour = parseInt(slot.split(':')[0]);
                return hour >= 10 && hour < 18;
            });
            availableSlots = defaultSlots.filter(slot => !bookedSlots.includes(slot));
            scheduleType = 'default';
            console.log(`   📍 Using default schedule (10:00-18:00)`);
        }

        // Format slots for display with time range
        const formattedSlots = availableSlots.map(slot => {
            const hour = parseInt(slot.split(':')[0]);
            const nextHour = hour + 1;
            const nextHourStr = `${nextHour.toString().padStart(2, '0')}:00`;
            return {
                time: slot,
                display: `${slot} - ${nextHourStr}`,
                available: true
            };
        });

        res.json({
            success: true,
            data: {
                date,
                availableSlots: availableSlots,
                formattedSlots,
                bookedSlots,
                totalBookings: bookedSlots.length,
                isOff,
                scheduleType,
                hasCustomSchedule: !!schedule,
                customSlotCount: schedule?.customSlots?.length || 0
            }
        });

    } catch (error) {
        console.error('❌ Error fetching time slots:', error);
        res.status(500).json({
            success: false,
            message: 'Error fetching time slots'
        });
    }
});

// ============================================
// ROUTE 2: POST /book - DISABLED (payment is now required)
// Use POST /payments/create-checkout-session instead
// ============================================
router.post('/book', (req, res) => {
    res.status(410).json({
        success: false,
        message: 'Booking now requires payment. Please use the payment checkout.'
    });
});

// ============================================
// ROUTE 3: GET /check/:date/:time - Check slot availability (PUBLIC)
// URL: /appointments/check/2026-02-27/10:00
// ============================================
router.get('/check/:date/:time', async (req, res) => {
    try {
        const { date, time } = req.params;

        const appointment = await Appointment.findOne({
            date: date,
            time: time,
            ...activeSlotFilter()
        });

        res.json({
            success: true,
            available: !appointment,
            status: appointment?.status || null
        });

    } catch (error) {
        console.error('Error checking slot:', error);
        res.status(500).json({
            success: false,
            message: 'Error checking slot'
        });
    }
});

// ============================================
// ROUTE 4: GET /status/:referenceId - Check appointment status (PUBLIC)
// URL: /appointments/status/APP123456
// ============================================
router.get('/status/:referenceId', async (req, res) => {
    try {
        const { referenceId } = req.params;

        const appointment = await Appointment.findOne({ referenceId: referenceId });

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found'
            });
        }

        res.json({
            success: true,
            data: {
                referenceId: appointment.referenceId,
                name: appointment.name,
                date: appointment.date,
                time: appointment.time,
                status: appointment.status
            }
        });

    } catch (error) {
        console.error('Error checking status:', error);
        res.status(500).json({
            success: false,
            message: 'Error checking appointment status'
        });
    }
});

module.exports = router;