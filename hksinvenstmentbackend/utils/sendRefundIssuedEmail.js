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

const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));

const formatCents = (cents, currency) =>
    `${((cents || 0) / 100).toFixed(2)} ${String(currency || '').toUpperCase()}`.trim();

// Sent to the customer when a refund has been issued
exports.sendRefundIssuedEmail = async (appointment, refund) => {
    const transporter = createTransporter();

    const amount = formatCents(refund.amount, refund.currency || appointment.currency);
    // Confirm this wording with the client
    const timing = process.env.REFUND_TIMING_TEXT || '5 to 10 business days';

    const dateText = new Date(appointment.date + 'T00:00:00').toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    });
    const nextHour = parseInt(String(appointment.time).split(':')[0]) + 1;

    const mailOptions = {
        from: `"HKS Investment" <${process.env.EMAIL_USER}>`,
        to: appointment.email,
        subject: `💳 Refund Issued - ${appointment.referenceId}`,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <div style="background: linear-gradient(to right, #5e2690, #7a3db8); padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
                    <h1 style="color: white; margin: 0;">Refund Issued</h1>
                </div>

                <div style="padding: 30px; background: #f7f5fb; border-radius: 0 0 10px 10px;">
                    <h2 style="color: #333;">Dear ${escapeHtml(appointment.name)},</h2>

                    <p style="color: #555; line-height: 1.6;">
                        A refund of <strong>${escapeHtml(amount)}</strong> has been issued to the card you used for your payment.
                    </p>

                    <div style="background: white; padding: 25px; border-radius: 10px; margin: 25px 0; border-left: 5px solid #5e2690;">
                        <h3 style="color: #5e2690; margin-top: 0;">Refund Details:</h3>
                        <p style="margin: 10px 0;"><strong>Reference ID:</strong> ${escapeHtml(appointment.referenceId)}</p>
                        <p style="margin: 10px 0;"><strong>Appointment:</strong> ${escapeHtml(dateText)}, ${escapeHtml(appointment.time)} - ${nextHour}:00</p>
                        <p style="margin: 10px 0;"><strong>Refund amount:</strong> ${escapeHtml(amount)}</p>
                    </div>

                    <div style="background: #f0e6f6; padding: 20px; border-radius: 10px; margin: 20px 0; border: 1px solid #5e2690;">
                        <h4 style="color: #5e2690; margin-top: 0;">When will I see it?</h4>
                        <p style="color: #555; margin: 0; line-height: 1.6;">
                            It can take ${escapeHtml(timing)} for the refund to appear on your statement, depending on your bank.
                        </p>
                    </div>

                    <div style="text-align: center; margin-top: 30px;">
                        <a href="mailto:${escapeHtml(process.env.EMAIL_USER)}" style="background: #5e2690; color: white; padding: 12px 24px; text-decoration: none; border-radius: 25px; display: inline-block;">
                            Contact Support
                        </a>
                    </div>
                </div>

                <div style="text-align: center; margin-top: 20px; color: #888; font-size: 12px;">
                    <p>© ${new Date().getFullYear()} HKS Investment. All rights reserved.</p>
                </div>
            </div>
        `
    };

    const info = await transporter.sendMail(mailOptions);
    console.log('📧 Refund email sent: ', info.messageId);
    return info;
};