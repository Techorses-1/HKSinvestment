const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { stripe, paymentConfig } = require('../config/stripe'); // <-- same path you used before

const ALLOWED_DAYS = [7, 15, 30, 60, 90];
const BUSINESS_TIMEZONE = process.env.BUSINESS_TIMEZONE || 'America/Halifax';

// Helper: Verify admin token (same check as the other admin files)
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

// ============================================
// TIMEZONE HELPERS (no extra npm package needed)
// ============================================

// Offset (ms) of the timezone at a given moment: local time minus UTC
const getTzOffsetMs = (timestamp, timeZone) => {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    }).formatToParts(new Date(timestamp));

    const get = (type) => parseInt(parts.find((p) => p.type === type).value, 10);
    const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));

    return asUTC - Math.floor(timestamp / 1000) * 1000;
};

// The exact moment (UTC ms) when a calendar day starts (00:00) in the timezone
const startOfDayInTz = (year, month, day, timeZone) => {
    const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
    let result = guess - getTzOffsetMs(guess, timeZone);
    // re-check once, in case the offset changed (daylight saving)
    result = guess - getTzOffsetMs(result, timeZone);
    return result;
};

// "YYYY-MM-DD" of a moment, in the business timezone
const makeDayKeyFormatter = (timeZone) =>
    new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });

// Range start (Unix seconds) + the list of every calendar day in the range (Halifax time)
const getRange = (days, timeZone) => {
    const dayKey = makeDayKeyFormatter(timeZone);
    const now = new Date();

    // today's calendar date in the business timezone
    const [ty, tm, td] = dayKey.format(now).split('-').map((n) => parseInt(n, 10));

    // go back N calendar days (done on the calendar, so daylight saving can't break it)
    const back = new Date(Date.UTC(ty, tm - 1, td - days));

    const startMs = startOfDayInTz(
        back.getUTCFullYear(),
        back.getUTCMonth() + 1,
        back.getUTCDate(),
        timeZone
    );

    // every day from "back" until today, as YYYY-MM-DD
    const dayKeys = [];
    for (let i = 0; i <= days; i++) {
        const d = new Date(Date.UTC(ty, tm - 1, td - days + i));
        dayKeys.push(d.toISOString().slice(0, 10));
    }

    return { startUnix: Math.floor(startMs / 1000), dayKeys, dayKey };
};

const emptyDay = (date) => ({
    date,
    gross: 0,
    refunds: 0,
    fees: 0,
    disputes: 0,
    net: 0,
    payments: 0,
    refundCount: 0
});

// ============================================
// GET /admin/stripe-stats?days=30
// days: 7 | 15 | 30 | 60 | 90
// Everything is read live from Stripe balance transactions.
// All amounts are in cents.
// ============================================
router.get('/stripe-stats', verifyAdmin, async (req, res) => {
    try {
        const days = parseInt(req.query.days, 10) || 30;

        if (!ALLOWED_DAYS.includes(days)) {
            return res.status(400).json({
                success: false,
                message: `days must be one of: ${ALLOWED_DAYS.join(', ')}`
            });
        }

        const { startUnix, dayKeys, dayKey } = getRange(days, BUSINESS_TIMEZONE);
        const endUnix = Math.floor(Date.now() / 1000);
        const currency = paymentConfig.currency; // e.g. 'cad'

        const totals = {
            gross: 0,
            refunds: 0,
            fees: 0,
            disputes: 0,
            net: 0,
            paymentCount: 0,
            refundCount: 0,
            disputeCount: 0,
            skippedOtherCurrency: 0
        };

        // one row per day, all zeros to start (so the chart has no gaps)
        const dailyMap = new Map(dayKeys.map((k) => [k, emptyDay(k)]));

        // Loop through every page automatically (100 per call)
        for await (const bt of stripe.balanceTransactions.list({
            created: { gte: startUnix, lte: endUnix },
            limit: 100
        })) {
            if (bt.currency !== currency) {
                totals.skippedOtherCurrency += 1;
                continue;
            }

            // which day (Halifax time) does this transaction belong to
            const key = dayKey.format(new Date(bt.created * 1000));
            if (!dailyMap.has(key)) dailyMap.set(key, emptyDay(key));
            const day = dailyMap.get(key);

            switch (bt.reporting_category) {
                case 'charge':
                    totals.gross += bt.amount;
                    totals.fees += bt.fee;
                    totals.net += bt.net;
                    totals.paymentCount += 1;

                    day.gross += bt.amount;
                    day.fees += bt.fee;
                    day.net += bt.net;
                    day.payments += 1;
                    break;

                case 'refund':
                    // refund amounts come as negative numbers from Stripe
                    totals.refunds += Math.abs(bt.amount);
                    totals.fees += bt.fee;
                    totals.net += bt.net;
                    totals.refundCount += 1;

                    day.refunds += Math.abs(bt.amount);
                    day.fees += bt.fee;
                    day.net += bt.net;
                    day.refundCount += 1;
                    break;

                case 'dispute':
                    totals.disputes += Math.abs(bt.amount);
                    totals.fees += bt.fee;
                    totals.net += bt.net;
                    totals.disputeCount += 1;

                    day.disputes += Math.abs(bt.amount);
                    day.fees += bt.fee;
                    day.net += bt.net;
                    break;

                case 'dispute_reversal':
                    // dispute won: money comes back
                    totals.disputes -= Math.abs(bt.amount);
                    totals.fees += bt.fee;
                    totals.net += bt.net;

                    day.disputes -= Math.abs(bt.amount);
                    day.fees += bt.fee;
                    day.net += bt.net;
                    break;

                default:
                    // payouts, transfers, other fees etc. are not part of these cards
                    break;
            }
        }

        // sorted oldest to newest
        const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

        res.json({
            success: true,
            data: {
                days,
                currency,
                timezone: BUSINESS_TIMEZONE,
                range: {
                    from: new Date(startUnix * 1000).toISOString(),
                    to: new Date(endUnix * 1000).toISOString()
                },
                gross: totals.gross,
                refunds: totals.refunds,
                fees: totals.fees,
                disputes: totals.disputes,
                net: totals.net,                              // after refunds and Stripe fees
                netBeforeFees: totals.gross - totals.refunds, // simple net (gross - refunds)
                counts: {
                    payments: totals.paymentCount,
                    refunds: totals.refundCount,
                    disputes: totals.disputeCount
                },
                skippedOtherCurrency: totals.skippedOtherCurrency,
                daily                                          // NEW: one row per day, Halifax time
            }
        });
    } catch (error) {
        console.error('❌ stripe-stats error:', error);
        res.status(500).json({
            success: false,
            message: 'Could not load Stripe stats. Please try again.'
        });
    }
});

module.exports = router;