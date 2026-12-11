const nodemailer = require('nodemailer');

// Same SMTP settings as models/emailService.js
const createTransporter = () => {
    return nodemailer.createTransport({
        host: 'smtp.hostinger.com',
        port: 465,
        secure: true,
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS
        },
        tls: {
            rejectUnauthorized: false
        }
    });
};

const getAdminEmails = () => [process.env.EMAIL_USER];

const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));

// Sent when a customer PAID but the slot could not be given to them.
// The admin must refund the payment manually in the Stripe dashboard.
exports.sendRefundAlert = async (appointment, reason) => {
    const transporter = createTransporter();
    const adminEmails = getAdminEmails();

    const amount = ((appointment.amountPaid || 0) / 100).toFixed(2);
    const currency = String(appointment.currency || '').toUpperCase();

    // Test keys open the Stripe test dashboard, live keys open the live one
    const isTestKey = /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY || '');
    const stripeBase = isTestKey ? 'https://dashboard.stripe.com/test' : 'https://dashboard.stripe.com';
    const paymentLink = appointment.stripePaymentIntentId
        ? `${stripeBase}/payments/${appointment.stripePaymentIntentId}`
        : null;

    const nextHour = parseInt(String(appointment.time || '0').split(':')[0]) + 1;

    const mailOptions = {
        from: `"HKS Investment" <${process.env.EMAIL_USER}>`,
        to: adminEmails.join(', '),
        subject: `🚨 REFUND NEEDED - ${appointment.referenceId}`,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <div style="background: linear-gradient(to right, #e74c3c, #c0392b); padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
                    <h1 style="color: white; margin: 0;">Refund Needed</h1>
                </div>

                <div style="padding: 30px; background: #fef5f5; border-radius: 0 0 10px 10px;">
                    <p style="color: #555; line-height: 1.6;">
                        A customer <strong>paid</strong>, but their appointment slot could not be given to them.
                        Please <strong>refund this payment in Stripe</strong> and contact the customer.
                    </p>

                    <div style="background: white; padding: 25px; border-radius: 10px; margin: 25px 0; border-left: 5px solid #e74c3c;">
                        <p style="margin: 10px 0;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>
                        <p style="margin: 10px 0;"><strong>Reference ID:</strong> ${escapeHtml(appointment.referenceId)}</p>
                        <p style="margin: 10px 0;"><strong>Name:</strong> ${escapeHtml(appointment.name)}</p>
                        <p style="margin: 10px 0;"><strong>Email:</strong> ${escapeHtml(appointment.email)}</p>
                        <p style="margin: 10px 0;"><strong>Phone:</strong> ${escapeHtml(appointment.phone)}</p>
                        <p style="margin: 10px 0;"><strong>Requested slot:</strong> ${escapeHtml(appointment.date)} ${escapeHtml(appointment.time)} - ${nextHour}:00</p>
                        <p style="margin: 10px 0;"><strong>Amount paid:</strong> ${amount} ${escapeHtml(currency)}</p>
                        ${appointment.couponCode ? `<p style="margin: 10px 0;"><strong>Coupon:</strong> ${escapeHtml(appointment.couponCode)}</p>` : ''}
                        ${appointment.stripePaymentIntentId ? `<p style="margin: 10px 0;"><strong>Stripe payment ID:</strong> ${escapeHtml(appointment.stripePaymentIntentId)}</p>` : ''}
                    </div>

                    <div style="text-align: center; margin-top: 30px;">
                        ${paymentLink ? `<a href="${paymentLink}" style="background: #5e2690; color: white; padding: 12px 24px; text-decoration: none; border-radius: 25px; display: inline-block; margin: 0 10px;">Open payment in Stripe</a>` : ''}
                        <a href="mailto:${escapeHtml(appointment.email)}" style="background: #27ae60; color: white; padding: 12px 24px; text-decoration: none; border-radius: 25px; display: inline-block; margin: 0 10px;">Contact customer</a>
                    </div>
                </div>
            </div>
        `
    };

    const info = await transporter.sendMail(mailOptions);
    console.log('📧 Refund alert sent: ', info.messageId);
    return info;
};