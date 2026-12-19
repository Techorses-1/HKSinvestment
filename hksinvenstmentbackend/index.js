const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const path = require('path');
const { body, validationResult } = require("express-validator");
const connectDB = require("./config/mongodb");
const Appointment = require("./models/AppointmentSchema");
const { sendAppointmentConfirmation, sendAdminNotification } = require("./models/emailService");

dotenv.config();

const app = express();

// Middleware
app.use(cors({
    origin: ['https://hksinvestment.com', 'http://localhost:5173', 'https://hksinvestment.vercel.app'],
    credentials: true
}));

// ⚠️ Stripe webhook MUST be before express.json()
const stripeWebhookRoutes = require('./routes/stripeWebhook');
app.use('/stripe', stripeWebhookRoutes);


app.use(express.json());
app.use(express.urlencoded({ extended: true }));


// TEMPORARY test pages (delete before going live)
app.use('/test', express.static(path.join(__dirname, 'test-public'), { extensions: ['html'] }));

// Connect MongoDB
connectDB();

// Release unpaid slot holds that have expired (runs every 5 minutes)
const { releaseExpiredHolds } = require('./utils/holds');
setInterval(() => {
    releaseExpiredHolds().catch(err => console.error('Hold cleanup error:', err.message));
}, 5 * 60 * 1000);



const authRoutes = require('./routes/auth');
const appointmentRoutes = require('./routes/appointments');
const adminappointmentsRoutes = require('./routes/adminSchedule');
const adminApproveRoutes = require('./routes/adminapprove');
const contactRoutes = require('./routes/contact');
const generalInquiryRoutes = require('./routes/generalInquiry');
const serviceInquiryRoutes = require('./routes/serviceInquiry');
const careerRoutes = require('./routes/career');
const dashboardRoutes = require('./routes/dashboard');
const feedbackRoutes = require('./routes/feedback');
const reviewRoutes = require('./routes/review');


const paymentRoutes = require('./routes/payments');
const adminRefundRoutes = require('./routes/adminRefunds');
const adminStripeStatsRoutes = require('./routes/adminStripeStats');



// Use auth routes
app.use('/admin', authRoutes);
app.use('/appointments', appointmentRoutes);
app.use('/admin', adminappointmentsRoutes);
app.use('/admin', adminApproveRoutes);
app.use('/contact', contactRoutes);
app.use('/general-inquiry', generalInquiryRoutes);
app.use('/service-inquiry', serviceInquiryRoutes);
app.use('/career', careerRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/feed', feedbackRoutes);
app.use('/review', reviewRoutes);



app.use('/payments', paymentRoutes);
app.use('/admin/refunds', adminRefundRoutes);
app.use('/admin', adminStripeStatsRoutes);



// Test route
app.get("/", (req, res) => {
    res.send("HKS Investment Backend Updated Running...");
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({
        success: false,
        error: "Something went wrong!"
    });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🔥 Server running on port ${PORT}`));