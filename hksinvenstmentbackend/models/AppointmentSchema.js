const mongoose = require('mongoose');
const { ALL_TIME_SLOTS } = require('./DailySchedule');

// Statuses that keep a slot locked (nobody else can take it)
const SLOT_LOCKING_STATUSES = ['awaiting_payment', 'pending', 'approved'];

// One refund (money given back to the customer)
const RefundSchema = new mongoose.Schema({
    stripeRefundId: { type: String, trim: true },
    amount: { type: Number, required: true },          // in cents
    currency: { type: String, lowercase: true, trim: true },
    reason: { type: String, trim: true, maxlength: 400 },
    source: {
        type: String,
        enum: ['admin_panel', 'stripe_dashboard'],
        default: 'admin_panel'
    },
    refundedBy: { type: String, trim: true },
    status: {
        type: String,
        enum: ['pending', 'requires_action', 'succeeded', 'failed', 'canceled'],
        default: 'pending'
    },
    failureReason: { type: String, trim: true },
    emailSent: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});

const AppointmentSchema = new mongoose.Schema({
    name: {
        type: String,
        required: [true, 'Name is required'],
        trim: true
    },
    email: {
        type: String,
        required: [true, 'Email is required'],
        lowercase: true,
        trim: true,
        match: [/^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/, 'Please enter a valid email']
    },
    phone: {
        type: String,
        required: [true, 'Phone number is required'],
        trim: true
    },
    date: {
        type: String, // YYYY-MM-DD to match DailySchedule
        required: [true, 'Date is required'],
        validate: {
            validator: function (value) {
                const today = new Date();
                const todayStr = today.toISOString().split('T')[0];
                return value >= todayStr;
            },
            message: 'Date cannot be in the past'
        }
    },
    time: {
        type: String,
        required: [true, 'Time slot is required'],
        enum: ALL_TIME_SLOTS,
        trim: true
    },
    reason: {
        type: String,
        default: "Financial Consultation"
    },
    message: {
        type: String,
        trim: true,
        maxlength: [500, 'Message cannot exceed 500 characters']
    },

    // awaiting_payment = slot held, not paid yet
    // expired          = hold released because payment never completed
    status: {
        type: String,
        enum: ['awaiting_payment', 'pending', 'approved', 'rejected', 'expired'],
        default: 'pending'
    },

    // ===== PAYMENT FIELDS =====
    // partially_refunded = some money given back, some kept
    // refunded           = everything given back
    paymentStatus: {
        type: String,
        enum: ['unpaid', 'paid', 'partially_refunded', 'refund_needed', 'refunded', 'not_required'],
        default: 'unpaid'
    },
    stripeSessionId: { type: String, trim: true },
    stripePaymentIntentId: { type: String, trim: true },
    amountPaid: { type: Number, default: 0 },      // in cents
    discountAmount: { type: Number, default: 0 },  // in cents
    currency: { type: String, lowercase: true, trim: true },
    couponCode: { type: String, uppercase: true, trim: true },
    holdExpiresAt: { type: Date },
    paidAt: { type: Date },
    // ==========================

    // ===== REFUND FIELDS =====
    amountRefunded: { type: Number, default: 0 },  // in cents, always kept in sync with "refunds"
    refunds: { type: [RefundSchema], default: [] },
    refundRev: { type: Number, default: 0 },       // guards against two changes at the same moment
    // =========================

    bookedByAdmin: {
        type: Boolean,
        default: false
    },
    adminEmail: {
        type: String,
        trim: true
    },
    referenceId: {
        type: String,
        unique: true,
        default: function () {
            return 'APP' + Date.now() + Math.random().toString(36).substr(2, 4).toUpperCase();
        }
    },
    reviewedBy: {
        type: String,
        trim: true
    },
    reviewedAt: {
        type: Date
    }
}, {
    timestamps: true
});

// One locked appointment per date + time.
// Slot is locked while status is awaiting_payment, pending or approved.
AppointmentSchema.index(
    { date: 1, time: 1 },
    {
        unique: true,
        partialFilterExpression: { status: { $in: SLOT_LOCKING_STATUSES } }
    }
);

// For the cleanup job (finds expired holds fast)
AppointmentSchema.index({ status: 1, holdExpiresAt: 1 });

// For the refund webhook (finds a booking by its Stripe payment)
AppointmentSchema.index({ stripePaymentIntentId: 1 });

// Virtual for formatted time range
AppointmentSchema.virtual('timeRange').get(function () {
    if (!this.time) return '';
    const hour = parseInt(this.time.split(':')[0]);
    const nextHour = hour + 1;
    const nextHourStr = `${nextHour.toString().padStart(2, '0')}:00`;
    return `${this.time} - ${nextHourStr}`;
});

// Method to check if slot is locked by this appointment
AppointmentSchema.methods.isActive = function () {
    return SLOT_LOCKING_STATUSES.includes(this.status);
};

const Appointment = mongoose.model('Appointment', AppointmentSchema);

module.exports = Appointment;
module.exports.SLOT_LOCKING_STATUSES = SLOT_LOCKING_STATUSES;