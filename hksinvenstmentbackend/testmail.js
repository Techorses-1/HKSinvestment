require('dotenv').config();
const nodemailer = require('nodemailer');

const t = nodemailer.createTransport({
    host: 'smtp.hostinger.com',
    port: 465,
    secure: true,
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
});

t.verify()
    .then(() => console.log('✅ Login OK'))
    .catch(e => console.log('❌', e.message));