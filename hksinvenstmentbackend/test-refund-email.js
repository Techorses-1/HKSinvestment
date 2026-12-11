require('dotenv').config();
const { sendRefundAlert } = require('./utils/sendRefundAlert');

sendRefundAlert({
    referenceId: 'APPTEST123',
    name: 'Test User',
    email: 'test@example.com',
    phone: '9025551234',
    date: '2026-12-20',
    time: '11:00',
    amountPaid: 90,
    currency: 'cad',
    couponCode: 'TEST10',
    stripePaymentIntentId: 'pi_test_123'
}, 'Test of the refund alert email')
    .then(() => console.log('DONE'))
    .catch((e) => console.error('FAILED:', e.message));