import React, { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import { Formik, Form, Field, ErrorMessage } from "formik";
import * as Yup from "yup";
import { toast, ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import { loadStripe } from "@stripe/stripe-js";
import { EmbeddedCheckoutProvider, EmbeddedCheckout } from "@stripe/react-stripe-js";
import {
    FiUser,
    FiPhone,
    FiMail,
    FiCalendar,
    FiClock,
    FiArrowRight,
    FiCheckCircle,
    FiXCircle,
    FiLoader,
    FiEdit3,
    FiAlertCircle,
    FiInfo,
    FiSearch,
    FiX,
    FiLock,
    FiTag
} from "react-icons/fi";
import "./AppointmentSection.scss";
import "./PaymentModal.scss";
// ===== IMPORT COUNTRY CODES =====
import { countryCodes, defaultCountry, getCountryByCode } from "../../../Componenents/countryCodes/countryCodes";

// ===== PAYMENT SETTINGS =====
const API_URL = import.meta.env.VITE_API_URL;
const STRIPE_KEY = import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY;
// loadStripe must be called outside the component
const stripePromise = STRIPE_KEY ? loadStripe(STRIPE_KEY) : null;
const PREV_SESSION_KEY = "hks_prev_checkout_session";
const SESSION_ID_REGEX = /^cs_(test|live)_[A-Za-z0-9]+$/;

// ===== REASON FOR CONTACT (keep same as backend routes/payments.js) =====
const CONTACT_REASONS = [
    "Financial Planning",
    "TFSA/RRSP/FHSA Investment",
    "Design your own portfolio"
];

const AppointmentSection = () => {
    const [selectedDate, setSelectedDate] = useState("");
    const [selectedTime, setSelectedTime] = useState(null);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isLoadingSlots, setIsLoadingSlots] = useState(false);
    const [bookedSlots, setBookedSlots] = useState([]);
    const [availableSlots, setAvailableSlots] = useState([]);
    const [allSlots, setAllSlots] = useState([]);
    const [isOff, setIsOff] = useState(false);
    const [scheduleType, setScheduleType] = useState('default');
    const [slotCount, setSlotCount] = useState(0);
    const [selectedCountry, setSelectedCountry] = useState(defaultCountry.code);
    const [phoneNumber, setPhoneNumber] = useState("");
    const [statusMessage, setStatusMessage] = useState(null);
    const [statusType, setStatusType] = useState(null);
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    const [searchTerm, setSearchTerm] = useState("");

    // ===== PAYMENT STATE =====
    const [priceInfo, setPriceInfo] = useState(null);          // { priceCents, currency, productName }
    const [priceError, setPriceError] = useState(false);
    const [couponInput, setCouponInput] = useState("");
    const [appliedCoupon, setAppliedCoupon] = useState(null);  // { code, discountAmount, finalAmount }
    const [couponError, setCouponError] = useState("");
    const [isApplyingCoupon, setIsApplyingCoupon] = useState(false);
    const [checkoutSession, setCheckoutSession] = useState(null); // { clientSecret, sessionId, referenceId, date, time }
    const [isPaymentOpen, setIsPaymentOpen] = useState(false);
    const [paymentResult, setPaymentResult] = useState(null);  // { status, data?, message? }

    const [searchParams, setSearchParams] = useSearchParams();
    const handledSessionRef = useRef(null);

    // Get today's date in YYYY-MM-DD format
    const getTodayDate = () => {
        const today = new Date();
        const year = today.getFullYear();
        const month = String(today.getMonth() + 1).padStart(2, '0');
        const day = String(today.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    const todayDate = getTodayDate();

    // Get max selectable date - Next 15 days from today
    const getMaxDate = () => {
        const today = new Date();
        today.setDate(today.getDate() + 14);
        const year = today.getFullYear();
        const month = String(today.getMonth() + 1).padStart(2, '0');
        const day = String(today.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    // Generate all possible default time slots (10 AM to 6 PM)
    const getAllDefaultTimeSlots = () => {
        const slots = [];
        for (let hour = 10; hour < 18; hour++) {
            const timeStr = `${hour.toString().padStart(2, '0')}:00`;
            slots.push(timeStr);
        }
        return slots;
    };

    // Fetch available slots when date is selected
    useEffect(() => {
        if (selectedDate) {
            fetchAvailableSlots(selectedDate);
        } else {
            setBookedSlots([]);
            setAvailableSlots([]);
            setAllSlots([]);
            setIsOff(false);
            setSelectedTime(null);
        }
    }, [selectedDate]);

    // Close dropdown when clicking outside
    useEffect(() => {
        const handleClickOutside = (event) => {
            if (isDropdownOpen && !event.target.closest('.country-dropdown')) {
                setIsDropdownOpen(false);
                setSearchTerm("");
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isDropdownOpen]);

    // ===== LOAD PRICE FROM BACKEND (no hardcoded price) =====
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(`${API_URL}/payments/config`);
                const json = await res.json();
                if (cancelled) return;
                if (json.success) {
                    setPriceInfo(json.data);
                } else {
                    setPriceError(true);
                }
            } catch (err) {
                if (!cancelled) setPriceError(true);
            }
        })();
        return () => { cancelled = true; };
    }, []);

    // ===== LOCK PAGE SCROLL WHILE A POPUP IS OPEN =====
    useEffect(() => {
        document.body.style.overflow = (isPaymentOpen || paymentResult) ? 'hidden' : '';
        return () => { document.body.style.overflow = ''; };
    }, [isPaymentOpen, paymentResult]);

    // ===== WHEN STRIPE SENDS THE CUSTOMER BACK: /contact?session_id=... =====
    useEffect(() => {
        const sid = searchParams.get('session_id');
        if (!sid || handledSessionRef.current === sid) return;
        handledSessionRef.current = sid;

        // remove session_id from the address so a refresh doesn't show the popup again
        const next = new URLSearchParams(searchParams);
        next.delete('session_id');
        setSearchParams(next, { replace: true });

        checkPaymentResult(sid);
    }, [searchParams]);

    // Ask the backend what happened with the payment
    const checkPaymentResult = async (sessionId) => {
        if (!SESSION_ID_REGEX.test(sessionId)) {
            setPaymentResult({ status: 'error', message: 'This payment link is not valid.' });
            return;
        }

        setPaymentResult({ status: 'loading' });

        try {
            let data = null;

            // The backend confirms a paid booking itself. We retry a few times just in case.
            for (let attempt = 0; attempt < 4; attempt++) {
                const res = await fetch(`${API_URL}/payments/session-status?session_id=${encodeURIComponent(sessionId)}`);
                const json = await res.json();
                if (!res.ok || !json.success) {
                    throw new Error(json.message || 'Could not check your payment');
                }
                data = json.data;

                const paidButNotRecorded =
                    data.sessionStatus === 'complete' &&
                    data.paymentStatus === 'paid' &&
                    !data.paymentRecorded &&
                    !data.paymentIssue;

                if (!paidButNotRecorded) break;
                await new Promise((resolve) => setTimeout(resolve, 2000));
            }

            let status = 'failed';
            if (data.paymentIssue) status = 'issue';
            else if (data.paymentRecorded) status = 'success';
            else if (data.sessionStatus === 'complete' && data.paymentStatus === 'paid') status = 'processing';

            if (status !== 'failed') {
                sessionStorage.removeItem(PREV_SESSION_KEY);
            }

            setPaymentResult({ status, data });
        } catch (error) {
            setPaymentResult({
                status: 'error',
                message: 'We could not check your payment status. If you were charged, please contact us.'
            });
        }
    };

    // Fetch available slots from API
    const fetchAvailableSlots = async (date) => {
        try {
            setIsLoadingSlots(true);
            toast.dismiss();

            const response = await fetch(
                `${import.meta.env.VITE_API_URL}/appointments/slots/${date}`
            );

            if (!response.ok) {
                throw new Error('Failed to fetch time slots');
            }

            const data = await response.json();

            if (data.success) {
                const booked = data.data.bookedSlots || [];
                const available = data.data.availableSlots || [];

                setBookedSlots(booked);
                setAvailableSlots(available);
                setIsOff(data.data.isOff || false);
                setScheduleType(data.data.scheduleType || 'default');
                setSlotCount(available.length || 0);

                let combinedSlots = [];

                if (data.data.isOff) {
                    combinedSlots = getAllDefaultTimeSlots().map(time => ({
                        time,
                        status: 'unavailable',
                        reason: 'day_off'
                    }));
                } else if (data.data.scheduleType === 'custom' && data.data.customSlotCount > 0) {
                    const allCustomSlots = [...new Set([...available, ...booked])].sort();
                    combinedSlots = allCustomSlots.map(time => ({
                        time,
                        status: booked.includes(time) ? 'booked' : 'available'
                    }));
                } else {
                    combinedSlots = getAllDefaultTimeSlots().map(time => ({
                        time,
                        status: booked.includes(time) ? 'booked' :
                            available.includes(time) ? 'available' : 'unavailable'
                    }));
                }

                let finalSlots = combinedSlots;
                let finalAvailable = available;
                let finalBooked = booked;

                if (date === todayDate) {
                    const currentHour = new Date().getHours();

                    finalSlots = combinedSlots.map(slot => {
                        const slotHour = parseInt(slot.time.split(':')[0]);
                        if (slotHour <= currentHour) {
                            return { ...slot, status: 'unavailable' };
                        }
                        return slot;
                    });

                    finalAvailable = finalSlots.filter(s => s.status === 'available').map(s => s.time);
                    finalBooked = finalSlots.filter(s => s.status === 'booked').map(s => s.time);
                }

                setAllSlots(finalSlots);
                setBookedSlots(finalBooked);
                setAvailableSlots(finalAvailable);
                setSlotCount(finalAvailable.length);

                if (selectedTime) {
                    if (finalBooked.includes(selectedTime) || !finalAvailable.includes(selectedTime)) {
                        setSelectedTime(null);
                    }
                }
            } else {
                throw new Error(data.message || 'Failed to fetch slots');
            }
        } catch (error) {
            console.error('Error fetching slots:', error);
            toast.error('Failed to load available time slots. Please try again.', {
                position: "top-right",
                autoClose: 3000
            });
            setBookedSlots([]);
            setAvailableSlots([]);
            setAllSlots([]);
        } finally {
            setIsLoadingSlots(false);
        }
    };

    // Handle date change
    const handleDateChange = (e) => {
        const newDate = e.target.value;
        const min = getMinDate();
        const max = getMaxDate();

        if (newDate && (newDate < min || newDate > max)) {
            toast.dismiss();
            toast.error(`Please select a date within the next 15 days (${min} to ${max})`, {
                position: "top-right",
                autoClose: 3000
            });
            setSelectedDate("");
        } else {
            setSelectedDate(newDate);
        }
        setSelectedTime(null);
        setStatusMessage(null);
        setStatusType(null);
    };

    // Handle time slot selection
    const handleTimeSlotClick = (time) => {
        const slot = allSlots.find(s => s.time === time);
        if (slot && slot.status === 'available') {
            setSelectedTime(time);
        }
    };

    // Function to set status message and auto-hide after 7 seconds
    const showStatusMessage = (message, type) => {
        setStatusMessage(message);
        setStatusType(type);

        if (window.statusTimeout) {
            clearTimeout(window.statusTimeout);
        }

        window.statusTimeout = setTimeout(() => {
            setStatusMessage(null);
            setStatusType(null);
        }, 7000);
    };

    // Get full phone number with country code
    const getFullPhoneNumber = () => {
        return selectedCountry + phoneNumber;
    };

    // Form validation schema
    const validationSchema = Yup.object({
        name: Yup.string()
            .required("Name is required")
            .min(2, "Name must be at least 2 characters"),
        email: Yup.string()
            .email("Invalid email address")
            .required("Email is required"),
        phone: Yup.string()
            .required("Phone number is required")
            .test('is-valid-phone', 'Please enter exactly 10 digits', function (value) {
                if (!value) return false;
                const digitsOnly = value.replace(/\D/g, '');
                return digitsOnly.length === 10;
            }),
        reason: Yup.string()
            .oneOf(CONTACT_REASONS, "Please select a reason for contact")
            .required("Please select a reason for contact")
    });

    // Initial form values
    const initialValues = {
        name: "",
        email: "",
        phone: "",
        reason: ""
    };

    // ===== MONEY HELPERS =====
    const formatMoney = (cents) => {
        if (!priceInfo) return "";
        const code = priceInfo.currency.toUpperCase();
        const amount = new Intl.NumberFormat('en-CA', { style: 'currency', currency: code }).format(cents / 100);
        return `${amount} ${code}`;
    };

    const getTotalCents = () => {
        if (!priceInfo) return 0;
        return appliedCoupon ? appliedCoupon.finalAmount : priceInfo.priceCents;
    };

    // ===== COUPON: APPLY / REMOVE =====
    const handleApplyCoupon = async () => {
        const code = couponInput.trim();
        if (!code) {
            setCouponError('Please enter a coupon code');
            return;
        }

        setIsApplyingCoupon(true);
        setCouponError("");

        try {
            const res = await fetch(`${API_URL}/payments/validate-coupon`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ couponCode: code })
            });
            const data = await res.json();

            if (!res.ok || !data.valid) {
                setAppliedCoupon(null);
                setCouponError(data.message || 'Invalid or expired coupon code');
                return;
            }

            setAppliedCoupon({
                code: data.code,
                discountAmount: data.discountAmount,
                finalAmount: data.finalAmount
            });
            setCouponInput(data.code);
        } catch (error) {
            setAppliedCoupon(null);
            setCouponError('Could not check the coupon. Please try again.');
        } finally {
            setIsApplyingCoupon(false);
        }
    };

    const handleRemoveCoupon = () => {
        setAppliedCoupon(null);
        setCouponInput("");
        setCouponError("");
    };

    // ===== PAY: hold the slot, then open the payment popup =====
    const handleSubmit = async (values, { resetForm, setFieldError }) => {
        if (!selectedDate) {
            toast.error("Please select a date", {
                position: "top-right",
                autoClose: 3000
            });
            return;
        }

        if (!selectedTime) {
            toast.error("Please select a time slot", {
                position: "top-right",
                autoClose: 3000
            });
            return;
        }

        // Phone validation - ensure it has exactly 10 digits
        const phoneDigits = phoneNumber.replace(/\D/g, '');
        if (phoneDigits.length !== 10) {
            setFieldError('phone', 'Phone number must be exactly 10 digits');
            return;
        }

        if (!priceInfo) {
            toast.error("The price could not be loaded. Please refresh the page.", {
                position: "top-right",
                autoClose: 4000
            });
            return;
        }

        if (!stripePromise) {
            toast.error("Payments are not available right now. Please contact us.", {
                position: "top-right",
                autoClose: 4000
            });
            return;
        }

        // A coupon was typed but not applied
        if (couponInput.trim() && !appliedCoupon) {
            setCouponError('Click Apply to use this coupon, or clear the field.');
            toast.error("Please click Apply for your coupon code, or clear the coupon field.", {
                position: "top-right",
                autoClose: 4000
            });
            return;
        }

        if (isPaymentOpen) return;

        setIsSubmitting(true);

        try {
            const payload = {
                name: values.name,
                email: values.email,
                phone: getFullPhoneNumber(),
                date: selectedDate,
                time: selectedTime,
                reason: values.reason,
                message: ""
            };

            if (appliedCoupon) {
                payload.couponCode = appliedCoupon.code;
            }

            // lets the same customer retry without waiting for the old hold to expire
            const previousSessionId = sessionStorage.getItem(PREV_SESSION_KEY);
            if (previousSessionId) {
                payload.previousSessionId = previousSessionId;
            }

            const response = await fetch(
                `${API_URL}/payments/create-checkout-session`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(payload)
                }
            );

            const data = await response.json();

            if (!response.ok || !data.success) {
                // slot taken: refresh the list so the customer sees the real availability
                if (response.status === 409 && selectedDate) {
                    fetchAvailableSlots(selectedDate);
                }
                throw new Error(data.message || 'Could not start the payment');
            }

            sessionStorage.setItem(PREV_SESSION_KEY, data.sessionId);

            setCheckoutSession({
                clientSecret: data.clientSecret,
                sessionId: data.sessionId,
                referenceId: data.referenceId,
                date: selectedDate,
                time: selectedTime
            });
            setIsPaymentOpen(true);
        } catch (error) {
            toast.dismiss();
            toast.error(error.message || 'Could not start the payment. Please try again.', {
                position: "top-right",
                autoClose: 5000
            });

            showStatusMessage(
                error.message || 'Could not start the payment. Please try again.',
                'error'
            );
        } finally {
            setIsSubmitting(false);
        }
    };

    // Stripe asks for the client secret once per payment popup
    const fetchClientSecret = useCallback(
        () => Promise.resolve(checkoutSession?.clientSecret),
        [checkoutSession?.clientSecret]
    );

    // Customer closed the payment popup without paying: free the slot
    const closePaymentModal = async () => {
        const session = checkoutSession;
        setIsPaymentOpen(false);
        setCheckoutSession(null);

        if (session?.sessionId) {
            try {
                await fetch(`${API_URL}/payments/cancel-hold`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: session.sessionId })
                });
            } catch (error) {
                // not a problem: the hold also expires by itself
            }
            if (selectedDate) fetchAvailableSlots(selectedDate);
        }
    };

    const closeResultModal = () => {
        setPaymentResult(null);
    };

    const formatDate = (dateString) => {
        if (!dateString) return "";
        const [year, month, day] = dateString.split('-');
        const date = new Date(year, month - 1, day);
        return date.toLocaleDateString('en-US', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric'
        });
    };

    const getMinDate = () => {
        return todayDate;
    };

    const getTimeRange = (time) => {
        const hour = parseInt(time.split(':')[0]);
        const nextHour = hour + 1;
        const nextHourStr = `${nextHour.toString().padStart(2, '0')}:00`;
        return `${time} - ${nextHourStr}`;
    };

    const getSlotStatusInfo = (status) => {
        switch (status) {
            case 'booked':
                return {
                    icon: <FiXCircle />,
                    text: 'Booked',
                    className: 'booked'
                };
            case 'unavailable':
                return {
                    icon: <FiXCircle />,
                    text: 'Unavailable',
                    className: 'unavailable'
                };
            case 'available':
                return {
                    icon: null,
                    text: 'Available',
                    className: 'available'
                };
            default:
                return {
                    icon: <FiAlertCircle />,
                    text: 'Not Available',
                    className: 'unavailable'
                };
        }
    };

    const getScheduleMessage = () => {
        if (isOff) {
            return "No appointments available on this date";
        }
        if (scheduleType === 'custom') {
            const availableCount = allSlots.filter(s => s.status === 'available').length;
            const bookedCount = allSlots.filter(s => s.status === 'booked').length;
            return `${availableCount} available, ${bookedCount} booked`;
        }
        return "All the time slots alloted in ADT or AST time zone.";
    };

    // Text and icon for the result popup
    const getResultContent = (result) => {
        switch (result.status) {
            case 'success':
                return {
                    icon: <FiCheckCircle />,
                    title: 'Appointment Requested!',
                    text: "Thank you! Your payment was received and your appointment request has been submitted. We'll review it and email you a confirmation shortly. If we are unable to confirm your appointment, your payment will be refunded."
                };
            case 'issue':
                return {
                    icon: <FiAlertCircle />,
                    title: 'Payment Received',
                    text: "Thank you! We have received your payment. We are working on your request, and you will receive a confirmation by email. Please keep your reference ID."
                };
            case 'processing':
                return {
                    icon: <FiClock />,
                    title: 'Payment Received',
                    text: "Your payment was received and your booking is being confirmed. You will get an email shortly. If you don't, please contact us with your reference ID."
                };
            case 'failed':
                return {
                    icon: <FiXCircle />,
                    title: 'Payment Not Completed',
                    text: "Your payment was not completed, so your appointment was not booked. Please select a time slot and try again."
                };
            default:
                return {
                    icon: <FiXCircle />,
                    title: 'Could Not Check Payment',
                    text: result.message || "We could not check your payment status. If you were charged, please contact us."
                };
        }
    };

    // Filter countries based on search
    const filteredCountries = countryCodes.filter(country =>
        country.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        country.code.includes(searchTerm)
    );

    // Get selected country display
    const getSelectedCountryDisplay = () => {
        const country = countryCodes.find(c => c.code === selectedCountry);
        return country || defaultCountry;
    };

    return (
        <>
            <ToastContainer />
            <motion.section
                className="appointment-section"
                id="appointment-section"
                initial="hidden"
                whileInView="visible"
                viewport={{ once: true, margin: "-100px" }}
                variants={{
                    hidden: { opacity: 0 },
                    visible: {
                        opacity: 1,
                        transition: {
                            staggerChildren: 0.1,
                            delayChildren: 0.2
                        }
                    }
                }}
            >
                <div className="appointment-header">
                    <motion.span
                        className="appointment-pill"
                        variants={{ hidden: { opacity: 0, y: 30 }, visible: { opacity: 1, y: 0, transition: { duration: 0.6 } } }}
                    >
                        Book Appointment
                    </motion.span>
                    <motion.h2 variants={{ hidden: { opacity: 0, y: 30 }, visible: { opacity: 1, y: 0, transition: { duration: 0.6 } } }}>
                        Schedule Your <span>Financial Consultation</span>
                    </motion.h2>
                    <motion.p variants={{ hidden: { opacity: 0, y: 30 }, visible: { opacity: 1, y: 0, transition: { duration: 0.6 } } }}>
                        Select a convenient time for<span className="mobile-br"><br /></span> your personalized financial<span className="mobile-br"><br /></span> planning session.
                    </motion.p>
                </div>

                <div className="appointment-content">
                    {/* LEFT SIDE - FORM */}
                    <motion.div
                        className="appointment-form-section"
                        variants={{ hidden: { opacity: 0, y: 30 }, visible: { opacity: 1, y: 0, transition: { duration: 0.6 } } }}
                    >
                        <div className="appointment-form-container">
                            <div className="form-header">
                                <div className="form-header-icon">
                                    <FiEdit3 />
                                </div>
                                <div className="form-header-content">
                                    <h3>Personal Information</h3>
                                    <p>Quick details to confirm your appointment.</p>
                                </div>
                            </div>

                            <Formik
                                initialValues={initialValues}
                                validationSchema={validationSchema}
                                onSubmit={handleSubmit}
                            >
                                {({ errors, touched, setFieldValue, setFieldError }) => (
                                    <Form className="appointment-form">
                                        <div className="form-group">
                                            <label htmlFor="name">
                                                <FiUser /> Full Name *
                                            </label>
                                            <Field
                                                type="text"
                                                id="name"
                                                name="name"
                                                placeholder="Enter your full name"
                                                className={`form-input ${errors.name && touched.name ? 'error' : ''}`}
                                            />
                                            <ErrorMessage name="name" component="div" className="error-message" />
                                        </div>

                                        <div className="form-group">
                                            <label htmlFor="email">
                                                <FiMail /> Email Address *
                                            </label>
                                            <Field
                                                type="email"
                                                id="email"
                                                name="email"
                                                placeholder="Enter your email"
                                                className={`form-input ${errors.email && touched.email ? 'error' : ''}`}
                                            />
                                            <ErrorMessage name="email" component="div" className="error-message" />
                                        </div>

                                        {/* Phone with Manual Country Code Dropdown */}
                                        <div className="form-group phone-group">
                                            <label htmlFor="phone">
                                                <FiPhone /> Phone Number *
                                            </label>
                                            <div className="phone-input-wrapper">
                                                {/* Country Code Dropdown */}
                                                <div className="country-dropdown">
                                                    <button
                                                        type="button"
                                                        className="country-select-btn"
                                                        onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                                                        aria-label="Select country code"
                                                    >
                                                        <span className="country-flag">
                                                            {getSelectedCountryDisplay().flag}
                                                        </span>
                                                        <span className="country-code">
                                                            {getSelectedCountryDisplay().code}
                                                        </span>
                                                        <span className={`dropdown-arrow ${isDropdownOpen ? 'open' : ''}`}>
                                                            ▾
                                                        </span>
                                                    </button>

                                                    {isDropdownOpen && (
                                                        <div className="country-dropdown-menu">
                                                            <div className="country-search">
                                                                <FiSearch className="search-icon" />
                                                                <input
                                                                    type="text"
                                                                    placeholder="Search country..."
                                                                    value={searchTerm}
                                                                    onChange={(e) => setSearchTerm(e.target.value)}
                                                                    onClick={(e) => e.stopPropagation()}
                                                                    autoFocus
                                                                />
                                                            </div>
                                                            <div className="country-list">
                                                                {filteredCountries.map((country, index) => (
                                                                    <button
                                                                        key={index}
                                                                        type="button"
                                                                        className={`country-item ${selectedCountry === country.code ? 'active' : ''}`}
                                                                        onClick={() => {
                                                                            setSelectedCountry(country.code);
                                                                            setIsDropdownOpen(false);
                                                                            setSearchTerm("");
                                                                        }}
                                                                    >
                                                                        <span className="country-flag">{country.flag}</span>
                                                                        <span className="country-name">{country.name}</span>
                                                                        <span className="country-code">{country.code}</span>
                                                                    </button>
                                                                ))}
                                                                {filteredCountries.length === 0 && (
                                                                    <div className="no-results">No countries found</div>
                                                                )}
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>

                                                {/* Phone Number Input */}
                                                <input
                                                    type="tel"
                                                    id="phone"
                                                    name="phone"
                                                    placeholder="Enter 10-digit phone number"
                                                    value={phoneNumber}
                                                    onChange={(e) => {
                                                        const value = e.target.value.replace(/\D/g, '');
                                                        if (value.length <= 10) {
                                                            setPhoneNumber(value);
                                                            setFieldValue('phone', value);
                                                            if (errors.phone && touched.phone) {
                                                                setFieldError('phone', undefined);
                                                            }
                                                        }
                                                    }}
                                                    className={`phone-number-input ${errors.phone && touched.phone ? 'error' : ''}`}
                                                />
                                            </div>
                                            <ErrorMessage name="phone" component="div" className="error-message" />
                                            {phoneNumber.length > 0 && phoneNumber.length !== 10 && (
                                                <div className="phone-hint">
                                                    <FiAlertCircle /> Phone number must be exactly 10 digits (current: {phoneNumber.length})
                                                </div>
                                            )}
                                        </div>

                                        <div className="form-group reason-group" role="radiogroup" aria-labelledby="reason-label">
                                            <label id="reason-label">
                                                <FiInfo /> Select the reason for contact *
                                            </label>
                                            <div className="reason-options">
                                                {CONTACT_REASONS.map((option) => (
                                                    <label key={option} className="reason-option">
                                                        <Field type="radio" name="reason" value={option} />
                                                        <span>{option}</span>
                                                    </label>
                                                ))}
                                            </div>
                                            <ErrorMessage name="reason" component="div" className="error-message" />
                                        </div>

                                        <div className="form-group">
                                            <label htmlFor="date">
                                                <FiCalendar /> Select Date *
                                            </label>
                                            <div className="date-picker-wrapper">
                                                <div className="date-input-container">
                                                    <FiCalendar className="date-input-icon" />
                                                    <input
                                                        type="date"
                                                        id="date"
                                                        name="date"
                                                        min={getMinDate()}
                                                        max={getMaxDate()}
                                                        value={selectedDate}
                                                        onChange={handleDateChange}
                                                        className="form-input date-picker-input"
                                                        required
                                                    />
                                                </div>
                                            </div>
                                            {!selectedDate && <div className="error-message">Please select a date</div>}
                                        </div>

                                        <div className="booking-note">
                                            <div className="booking-note-icon">
                                                <FiInfo />
                                            </div>
                                            <div className="booking-note-content">
                                                <p className="booking-note-title">Booking Information</p>
                                                <p className="booking-note-text">
                                                    Bookings are available for the next 15 calendar days (including today).
                                                    For dates beyond this period, please check back tomorrow.
                                                </p>
                                            </div>
                                        </div>

                                        {selectedDate && (
                                            <motion.div
                                                className="selected-date-display"
                                                initial={{ opacity: 0, y: -10 }}
                                                animate={{ opacity: 1, y: 0 }}
                                                transition={{ duration: 0.3 }}
                                            >
                                                <div className="selected-date-icon">
                                                    <FiCheckCircle />
                                                </div>
                                                <div className="selected-date-text">
                                                    <strong>Selected Date:</strong> {formatDate(selectedDate)}
                                                </div>
                                            </motion.div>
                                        )}

                                        <button type="submit" style={{ display: 'none' }} />
                                    </Form>
                                )}
                            </Formik>
                        </div>
                    </motion.div>

                    {/* RIGHT SIDE - TIME SLOTS */}
                    <motion.div
                        className="appointment-time-section"
                        variants={{ hidden: { opacity: 0, y: 30 }, visible: { opacity: 1, y: 0, transition: { duration: 0.6 } } }}
                    >
                        <div className="time-slots-container">
                            <div className="time-slots-header">
                                <h3>
                                    <FiClock /> Available Time Slots
                                </h3>
                                {selectedDate ? (
                                    <p>{getScheduleMessage()}</p>
                                ) : (
                                    <p>Please select a date first</p>
                                )}

                                {isLoadingSlots && (
                                    <div className="loading-slots">
                                        <FiLoader className="spinner" /> Loading available slots...
                                    </div>
                                )}

                                {isOff && selectedDate && (
                                    <div className="off-message">
                                        <FiAlertCircle /> This date is not available for appointments
                                    </div>
                                )}
                            </div>

                            {/* Time Slots Grid */}
                            {!isLoadingSlots && selectedDate && allSlots.length > 0 && (
                                <div className={`time-slots-grid ${allSlots.length > 8 ? 'scrollable' : ''}`}>
                                    {allSlots.map((slot, index) => {
                                        const statusInfo = getSlotStatusInfo(slot.status);
                                        const isSelected = selectedTime === slot.time;
                                        const isDisabled = slot.status !== 'available';
                                        const timeRange = getTimeRange(slot.time);

                                        return (
                                            <motion.button
                                                key={index}
                                                type="button"
                                                className={`time-slot ${statusInfo.className} ${isSelected ? 'selected' : ''}`}
                                                onClick={() => handleTimeSlotClick(slot.time)}
                                                disabled={isDisabled}
                                                whileHover={!isDisabled ? { scale: 1.05 } : {}}
                                                whileTap={!isDisabled ? { scale: 0.95 } : {}}
                                            >
                                                <div className="time-slot-content">
                                                    <div className="time-range">
                                                        <span className="time">{timeRange}</span>
                                                    </div>
                                                    <div className="time-slot-status">
                                                        {statusInfo.icon}
                                                        <span>{statusInfo.text}</span>
                                                    </div>
                                                </div>
                                                {isSelected && (
                                                    <motion.div
                                                        className="time-slot-indicator"
                                                        initial={{ scale: 0 }}
                                                        animate={{ scale: 1 }}
                                                        transition={{ type: "spring", stiffness: 200 }}
                                                    />
                                                )}
                                            </motion.button>
                                        );
                                    })}
                                </div>
                            )}

                            {/* No Slots Message */}
                            {!isLoadingSlots && selectedDate && allSlots.length === 0 && (
                                <div className="no-slots-message">
                                    <FiAlertCircle />
                                    <p>No time slots available on this date</p>
                                </div>
                            )}

                            {/* Selected Time Display */}
                            {selectedTime && (
                                <motion.div
                                    className="selected-time-display"
                                    initial={{ opacity: 0, y: -10 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    transition={{ duration: 0.3 }}
                                >
                                    <div className="selected-time-content">
                                        <div className="time-icon">
                                            <FiClock />
                                        </div>
                                        <div className="time-details">
                                            <h4>Selected Time Slot</h4>
                                            <p className="time-slot-detail">
                                                {getTimeRange(selectedTime)}
                                            </p>
                                            {selectedDate && (
                                                <p className="time-date-detail">
                                                    On {formatDate(selectedDate)}
                                                </p>
                                            )}
                                        </div>
                                    </div>
                                </motion.div>
                            )}

                            {/* ===== PRICE + COUPON ===== */}
                            <div className="pay-summary">
                                <h4 className="pay-summary-title">
                                    <FiLock /> Payment Summary
                                </h4>

                                {priceInfo ? (
                                    <>
                                        <div className="pay-row">
                                            <span>Consultation fee</span>
                                            <span>{formatMoney(priceInfo.priceCents)}</span>
                                        </div>

                                        {appliedCoupon && (
                                            <div className="pay-row pay-discount">
                                                <span>Coupon ({appliedCoupon.code})</span>
                                                <span>- {formatMoney(appliedCoupon.discountAmount)}</span>
                                            </div>
                                        )}

                                        <div className="pay-row pay-total">
                                            <span>Total</span>
                                            <span>{formatMoney(getTotalCents())}</span>
                                        </div>
                                    </>
                                ) : (
                                    <div className="pay-row pay-muted">
                                        {priceError ? 'Price could not be loaded. Please refresh the page.' : 'Loading price...'}
                                    </div>
                                )}

                                <div className="pay-coupon">
                                    <label htmlFor="coupon-code">
                                        <FiTag /> Have a coupon code?
                                    </label>
                                    <div className="pay-coupon-row">
                                        <input
                                            type="text"
                                            id="coupon-code"
                                            placeholder="Enter coupon code"
                                            value={couponInput}
                                            disabled={!!appliedCoupon || isApplyingCoupon}
                                            maxLength={50}
                                            onChange={(e) => {
                                                setCouponInput(e.target.value.toUpperCase());
                                                if (couponError) setCouponError("");
                                            }}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter') {
                                                    e.preventDefault();
                                                    if (!appliedCoupon) handleApplyCoupon();
                                                }
                                            }}
                                            className={couponError ? 'error' : ''}
                                        />
                                        {appliedCoupon ? (
                                            <button type="button" className="pay-coupon-btn remove" onClick={handleRemoveCoupon}>
                                                Remove
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                className="pay-coupon-btn"
                                                onClick={handleApplyCoupon}
                                                disabled={isApplyingCoupon || !couponInput.trim()}
                                            >
                                                {isApplyingCoupon ? 'Checking...' : 'Apply'}
                                            </button>
                                        )}
                                    </div>
                                    {couponError && <div className="pay-coupon-error">{couponError}</div>}
                                    {appliedCoupon && (
                                        <div className="pay-coupon-success">
                                            <FiCheckCircle /> Coupon applied
                                        </div>
                                    )}
                                </div>

                                <p className="pay-note">
                                    <FiInfo /> If we are unable to confirm your appointment, your payment will be refunded. Once your appointment is confirmed, the payment is non-refundable if you cancel or do not attend.
                                </p>
                            </div>

                            {/* Submit Button */}
                            <motion.button
                                type="button"
                                className="appointment-submit-btn"
                                onClick={() => {
                                    if (!selectedDate || !selectedTime) {
                                        toast.dismiss();
                                        toast.error("Please select both date and time", {
                                            position: "top-right",
                                            autoClose: 3000
                                        });
                                        return;
                                    }
                                    const form = document.querySelector('.appointment-form');
                                    if (form) {
                                        const submitEvent = new Event('submit', {
                                            cancelable: true,
                                            bubbles: true
                                        });
                                        form.dispatchEvent(submitEvent);
                                    }
                                }}
                                whileHover={{ scale: 1.05 }}
                                whileTap={{ scale: 0.98 }}
                                disabled={isSubmitting || !selectedDate || !selectedTime || isOff || !priceInfo}
                            >
                                {isSubmitting ? (
                                    <><FiLoader className="submit-spinner" /> Preparing payment...</>
                                ) : (
                                    "Pay & Request Appointment"
                                )}
                                <span><FiArrowRight /></span>
                            </motion.button>

                            {/* Status Message Below Submit Button */}
                            <AnimatePresence>
                                {statusMessage && (
                                    <motion.div
                                        className={`status-message ${statusType}`}
                                        initial={{ opacity: 0, y: 16, scale: 0.97 }}
                                        animate={{ opacity: 1, y: 0, scale: 1 }}
                                        exit={{ opacity: 0, y: -8, scale: 0.97 }}
                                        transition={{ duration: 0.3, ease: "easeOut" }}
                                    >
                                        <div className="status-message-content">
                                            <motion.div
                                                className="status-icon"
                                                initial={{ scale: 0, rotate: -30 }}
                                                animate={{ scale: 1, rotate: 0 }}
                                                transition={{ type: "spring", stiffness: 320, damping: 16, delay: 0.1 }}
                                            >
                                                {statusType === 'success' ? <FiCheckCircle /> : <FiXCircle />}
                                            </motion.div>
                                            <div className="status-text-wrap">
                                                <p className="status-title">
                                                    {statusType === 'success' ? 'Appointment Requested!' : 'Something Went Wrong'}
                                                </p>
                                                <p className="status-text">{statusMessage}</p>
                                            </div>
                                            <button
                                                type="button"
                                                className="status-close-btn"
                                                onClick={() => {
                                                    setStatusMessage(null);
                                                    setStatusType(null);
                                                }}
                                                aria-label="Dismiss message"
                                            >
                                                <FiX />
                                            </button>
                                        </div>
                                        <motion.div
                                            className="status-progress-bar"
                                            initial={{ width: "100%" }}
                                            animate={{ width: "0%" }}
                                            transition={{ duration: 7, ease: "linear" }}
                                        />
                                    </motion.div>
                                )}
                            </AnimatePresence>
                        </div>
                    </motion.div>
                </div>
            </motion.section>

            {/* ===== POPUPS (rendered on top of the whole page) ===== */}
            {createPortal(
                <>
                    {/* PAYMENT POPUP (Stripe embedded form) */}
                    <AnimatePresence>
                        {isPaymentOpen && checkoutSession && stripePromise && (
                            <motion.div
                                className="pay-overlay"
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={{ opacity: 0 }}
                            >
                                <motion.div
                                    className="pay-modal"
                                    role="dialog"
                                    aria-modal="true"
                                    aria-label="Secure payment"
                                    initial={{ opacity: 0, y: 30, scale: 0.98 }}
                                    animate={{ opacity: 1, y: 0, scale: 1 }}
                                    exit={{ opacity: 0, y: 20 }}
                                    transition={{ duration: 0.25 }}
                                >
                                    <div className="pay-modal-header">
                                        <div className="pay-modal-title">
                                            <h3><FiLock /> Secure Payment</h3>
                                            <p>
                                                {formatDate(checkoutSession.date)} &middot; {getTimeRange(checkoutSession.time)}
                                            </p>
                                            <p className="pay-modal-hold">Your time slot is held while you pay.</p>
                                        </div>
                                        <button
                                            type="button"
                                            className="pay-close-btn"
                                            onClick={closePaymentModal}
                                            aria-label="Close payment window"
                                        >
                                            <FiX />
                                        </button>
                                    </div>

                                    <div className="pay-modal-body">
                                        <EmbeddedCheckoutProvider
                                            key={checkoutSession.sessionId}
                                            stripe={stripePromise}
                                            options={{ fetchClientSecret }}
                                        >
                                            <EmbeddedCheckout />
                                        </EmbeddedCheckoutProvider>
                                    </div>
                                </motion.div>
                            </motion.div>
                        )}
                    </AnimatePresence>

                    {/* RESULT POPUP (after Stripe sends the customer back) */}
                    <AnimatePresence>
                        {paymentResult && (
                            <motion.div
                                className="pay-overlay"
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={{ opacity: 0 }}
                            >
                                <motion.div
                                    className={`pay-modal pay-result pay-result-${paymentResult.status}`}
                                    role="dialog"
                                    aria-modal="true"
                                    initial={{ opacity: 0, y: 30, scale: 0.98 }}
                                    animate={{ opacity: 1, y: 0, scale: 1 }}
                                    exit={{ opacity: 0, y: 20 }}
                                    transition={{ duration: 0.25 }}
                                >
                                    {paymentResult.status === 'loading' ? (
                                        <div className="pay-result-body">
                                            <div className="pay-result-icon loading"><FiLoader className="spinner" /></div>
                                            <h3>Checking your payment...</h3>
                                            <p>Please wait a moment.</p>
                                        </div>
                                    ) : (
                                        <div className="pay-result-body">
                                            <div className="pay-result-icon">
                                                {getResultContent(paymentResult).icon}
                                            </div>
                                            <h3>{getResultContent(paymentResult).title}</h3>
                                            <p>{getResultContent(paymentResult).text}</p>

                                            {paymentResult.data?.referenceId && (
                                                <div className="pay-result-details">
                                                    <div><span>Reference ID</span><strong>{paymentResult.data.referenceId}</strong></div>
                                                    {paymentResult.status !== 'issue' && paymentResult.data.date && (
                                                        <div><span>Date</span><strong>{formatDate(paymentResult.data.date)}</strong></div>
                                                    )}
                                                    {paymentResult.status !== 'issue' && paymentResult.data.time && (
                                                        <div><span>Time</span><strong>{getTimeRange(paymentResult.data.time)}</strong></div>
                                                    )}
                                                </div>
                                            )}

                                            <button type="button" className="pay-result-btn" onClick={closeResultModal}>
                                                {paymentResult.status === 'failed' ? 'Try Again' : 'Close'}
                                            </button>
                                        </div>
                                    )}
                                </motion.div>
                            </motion.div>
                        )}
                    </AnimatePresence>
                </>,
                document.body
            )}
        </>
    );
};

export default AppointmentSection;