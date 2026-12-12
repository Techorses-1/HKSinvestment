import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import { toast, ToastContainer } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';
import {
    FiSearch,
    FiRefreshCw,
    FiEye,
    FiAlertCircle,
    FiAlertTriangle,
    FiCheckCircle,
    FiClock,
    FiCalendar,
    FiRotateCcw,
    FiX,
    FiCreditCard,
    FiTag,
    FiInfo
} from 'react-icons/fi';
import './AdminRefunds.scss';

const API_URL = import.meta.env.VITE_API_URL;
const getToken = () => localStorage.getItem('adminToken');

// ===== HELPERS =====
const formatMoney = (cents, currency) => {
    const code = String(currency || 'cad').toUpperCase();
    return `${((cents || 0) / 100).toFixed(2)} ${code}`;
};

// "12.50" -> 1250 (no decimal math, so no rounding mistakes). Returns null if not a valid amount.
const parseAmountToCents = (text) => {
    const value = String(text || '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
    const [whole, fraction = ''] = value.split('.');
    return parseInt(whole, 10) * 100 + parseInt((fraction + '00').slice(0, 2), 10);
};

const formatDate = (dateString) => {
    if (!dateString) return '';
    const [year, month, day] = dateString.split('-');
    const date = new Date(year, month - 1, day);
    return date.toLocaleDateString('en-US', {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric'
    });
};

const getTimeRange = (time) => {
    if (!time) return '';
    const hour = parseInt(time.split(':')[0]);
    return `${time} - ${(hour + 1).toString().padStart(2, '0')}:00`;
};

const formatDateTime = (value) => (value ? new Date(value).toLocaleString() : '');

const BOOKING_STATUS_LABELS = {
    pending: 'Pending',
    approved: 'Approved',
    rejected: 'Rejected',
    expired: 'Slot lost',
    awaiting_payment: 'Awaiting payment'
};

const REFUND_STATUS_LABELS = {
    succeeded: 'Succeeded',
    pending: 'Pending',
    requires_action: 'Needs action',
    failed: 'Failed',
    canceled: 'Canceled'
};

const hasOnlinePayment = (item) =>
    item.amountPaid > 0 &&
    ['paid', 'partially_refunded', 'refunded', 'refund_needed'].includes(item.paymentStatus);

const getRefundState = (item) => {
    switch (item.paymentStatus) {
        case 'refunded':
            return { key: 'refunded', label: 'Fully refunded' };
        case 'partially_refunded':
            return { key: 'partial', label: 'Partly refunded' };
        case 'refund_needed':
            return { key: 'needed', label: 'Refund needed (slot lost)' };
        case 'paid':
            return { key: 'not-refunded', label: 'Not refunded' };
        default:
            return { key: 'none', label: 'No online payment' };
    }
};

const hasPendingRefund = (item) =>
    (item.refunds || []).some((r) => ['pending', 'requires_action'].includes(r.status));

const AdminRefunds = () => {
    const navigate = useNavigate();

    // ----- list state -----
    const [activeTab, setActiveTab] = useState('to-refund'); // 'to-refund' | 'approved'
    const [view, setView] = useState('needed');              // to-refund tab: 'needed' | 'all'
    const [paidOnly, setPaidOnly] = useState(false);         // approved tab: only bookings paid online
    const [searchTerm, setSearchTerm] = useState('');
    const [search, setSearch] = useState('');
    const [page, setPage] = useState(1);
    const [items, setItems] = useState([]);
    const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0, limit: 20 });
    const [summary, setSummary] = useState({ toRefund: 0, approvedTotal: 0, approvedRefundable: 0 });
    const [isLoading, setIsLoading] = useState(false);
    const [syncingId, setSyncingId] = useState(null);

    // ----- refund popup state -----
    const [refundTarget, setRefundTarget] = useState(null);
    const [amountInput, setAmountInput] = useState('');
    const [reasonInput, setReasonInput] = useState('');
    const [formError, setFormError] = useState('');
    const [step, setStep] = useState('form'); // 'form' | 'confirm'
    const [isIssuing, setIsIssuing] = useState(false);
    const issuingRef = useRef(false);

    // ----- details popup state -----
    const [detailsItem, setDetailsItem] = useState(null);

    // Must be logged in
    useEffect(() => {
        if (!getToken()) navigate('/admin-portal/login');
    }, [navigate]);

    // One place for every request (adds the login token, handles an expired login)
    const apiFetch = useCallback(async (path, options = {}) => {
        const res = await fetch(`${API_URL}${path}`, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${getToken()}`,
                ...(options.headers || {})
            }
        });

        let data = null;
        try {
            data = await res.json();
        } catch (error) {
            data = null;
        }

        if (res.status === 401) {
            toast.error('Your session has expired. Please log in again.');
            navigate('/admin-portal/login');
            return { res, data, unauthorized: true };
        }

        return { res, data, unauthorized: false };
    }, [navigate]);

    // Debounced search
    useEffect(() => {
        const timer = setTimeout(() => {
            setSearch(searchTerm.trim());
            setPage(1);
        }, 500);
        return () => clearTimeout(timer);
    }, [searchTerm]);

    const fetchSummary = useCallback(async () => {
        try {
            const { res, data, unauthorized } = await apiFetch('/admin/refunds/summary');
            if (unauthorized) return;
            if (res.ok && data?.success) setSummary(data.data);
        } catch (error) {
            console.error('Error loading refund summary:', error);
        }
    }, [apiFetch]);

    const fetchList = useCallback(async () => {
        try {
            setIsLoading(true);

            const params = new URLSearchParams({ page: String(page), limit: '20' });
            if (search) params.set('search', search);

            let path = '/admin/refunds/to-refund';
            if (activeTab === 'to-refund') {
                params.set('view', view);
            } else {
                path = '/admin/refunds/approved';
                if (paidOnly) params.set('paid', '1');
            }

            const { res, data, unauthorized } = await apiFetch(`${path}?${params.toString()}`);
            if (unauthorized) return;

            if (res.ok && data?.success) {
                setItems(data.data);
                setPagination(data.pagination);
            } else {
                toast.error(data?.message || 'Could not load bookings');
            }
        } catch (error) {
            console.error('Error loading bookings:', error);
            toast.error('Could not load bookings');
        } finally {
            setIsLoading(false);
        }
    }, [activeTab, view, paidOnly, search, page, apiFetch]);

    useEffect(() => {
        fetchList();
    }, [fetchList]);

    useEffect(() => {
        fetchSummary();
    }, [fetchSummary]);

    // Escape closes the popups (never while a refund is being sent)
    useEffect(() => {
        const onKey = (e) => {
            if (e.key !== 'Escape') return;
            if (refundTarget && !isIssuing) setRefundTarget(null);
            else if (detailsItem) setDetailsItem(null);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [refundTarget, detailsItem, isIssuing]);

    const switchTab = (tab) => {
        setActiveTab(tab);
        setPage(1);
    };

    const refreshAll = async () => {
        await Promise.all([fetchList(), fetchSummary()]);
    };

    // ===== REFUND POPUP =====
    const openRefundModal = (item) => {
        setRefundTarget(item);
        setAmountInput((item.remaining / 100).toFixed(2));
        setReasonInput('');
        setFormError('');
        setStep('form');
    };

    const closeRefundModal = () => {
        if (isIssuing) return;
        setRefundTarget(null);
    };

    // Step 1 -> step 2 (check everything before asking for the final confirmation)
    const handleReview = () => {
        const cents = parseAmountToCents(amountInput);
        if (cents === null || cents < 1) {
            setFormError('Enter a valid amount, for example 0.50');
            return;
        }
        if (cents > refundTarget.remaining) {
            setFormError(`The most you can refund is ${formatMoney(refundTarget.remaining, refundTarget.currency)}`);
            return;
        }
        const reason = reasonInput.trim();
        if (reason.length < 3) {
            setFormError('Please enter a reason (at least 3 characters)');
            return;
        }
        if (reason.length > 300) {
            setFormError('The reason is too long (300 characters at most)');
            return;
        }
        setFormError('');
        setStep('confirm');
    };

    const handleIssueRefund = async () => {
        if (issuingRef.current || !refundTarget) return;

        const cents = parseAmountToCents(amountInput);
        if (cents === null) return;

        issuingRef.current = true; // blocks a second click while this one is running
        setIsIssuing(true);

        try {
            const { res, data, unauthorized } = await apiFetch(`/admin/refunds/${refundTarget.id}/issue`, {
                method: 'POST',
                body: JSON.stringify({ amountCents: cents, reason: reasonInput.trim() })
            });
            if (unauthorized) return;

            if (res.ok && data?.success) {
                toast.success(`Refund of ${formatMoney(cents, refundTarget.currency)} issued`);
                setRefundTarget(null);
                await refreshAll();
            } else if (data?.unclear) {
                // Stripe did not answer: the refund may exist. Do not try again blindly.
                toast.warning(data.message, { autoClose: 12000 });
                setRefundTarget(null);
                await refreshAll();
            } else {
                setFormError(data?.message || 'The refund could not be issued');
                setStep('form');
            }
        } catch (error) {
            console.error('Error issuing refund:', error);
            setFormError('Network problem. Check the refund history before trying again.');
            setStep('form');
            await refreshAll();
        } finally {
            issuingRef.current = false;
            setIsIssuing(false);
        }
    };

    // ===== CHECK STATUS WITH STRIPE =====
    const handleSync = async (item) => {
        if (syncingId) return;
        setSyncingId(item.id);

        try {
            const { res, data, unauthorized } = await apiFetch(`/admin/refunds/${item.id}/sync`, { method: 'POST' });
            if (unauthorized) return;

            if (res.ok && data?.success) {
                toast.success('Checked with Stripe');
                await refreshAll();
            } else {
                toast.error(data?.message || 'Could not check with Stripe');
            }
        } catch (error) {
            console.error('Error checking refund status:', error);
            toast.error('Could not check with Stripe');
        } finally {
            setSyncingId(null);
        }
    };

    // ===== RENDER HELPERS =====
    const renderBookingBadge = (status) => (
        <span className={`refund-booking-badge ${status}`}>
            {BOOKING_STATUS_LABELS[status] || status}
        </span>
    );

    const renderRefundStateBadge = (item) => {
        const state = getRefundState(item);
        return (
            <div className="refund-state-wrap">
                <span className={`refund-state-badge ${state.key}`}>
                    {state.key === 'needed' && <FiAlertTriangle />}
                    {state.key === 'refunded' && <FiCheckCircle />}
                    {state.label}
                </span>
                {hasPendingRefund(item) && (
                    <span className="refund-pending-tag" title="A refund is on its way. Use Check status to update it.">
                        <FiClock /> Refund pending
                    </span>
                )}
            </div>
        );
    };

    const remainingForModal = refundTarget ? refundTarget.remaining : 0;
    const modalAmountCents = parseAmountToCents(amountInput);

    return (
        <>
            <ToastContainer position="top-right" theme="colored" />
            <motion.div
                className="admin-refunds"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.5 }}
            >
                {/* Header */}
                <div className="refunds-header">
                    <h2>Refund <span>Management</span></h2>
                    <p>Refund customers who were rejected, or give a partial refund after an approved meeting.</p>
                </div>

                {/* Summary cards */}
                <div className="refund-summary-grid">
                    <div className="refund-summary-card to-refund">
                        <div className="summary-icon"><FiRotateCcw /></div>
                        <div className="summary-info">
                            <span className="summary-label">Waiting for a refund</span>
                            <span className="summary-value">{summary.toRefund}</span>
                        </div>
                    </div>
                    <div className="refund-summary-card approved">
                        <div className="summary-icon"><FiCalendar /></div>
                        <div className="summary-info">
                            <span className="summary-label">Approved bookings</span>
                            <span className="summary-value">{summary.approvedTotal}</span>
                        </div>
                    </div>
                    <div className="refund-summary-card approved-paid">
                        <div className="summary-icon"><FiCreditCard /></div>
                        <div className="summary-info">
                            <span className="summary-label">Approved and refundable</span>
                            <span className="summary-value">{summary.approvedRefundable}</span>
                        </div>
                    </div>
                </div>

                {/* Tabs */}
                <div className="refund-tabs">
                    <button
                        type="button"
                        className={`refund-tab-btn ${activeTab === 'to-refund' ? 'active' : ''}`}
                        onClick={() => switchTab('to-refund')}
                    >
                        To refund
                        <span className="tab-count">{summary.toRefund}</span>
                    </button>
                    <button
                        type="button"
                        className={`refund-tab-btn ${activeTab === 'approved' ? 'active' : ''}`}
                        onClick={() => switchTab('approved')}
                    >
                        Approved
                        <span className="tab-count">{summary.approvedTotal}</span>
                    </button>
                </div>

                <p className="refund-tab-note">
                    <FiInfo />
                    {activeTab === 'to-refund'
                        ? 'Rejected bookings that were paid online, and paid bookings whose time slot was lost.'
                        : 'All approved bookings. Use Refund to give back part of the payment, for example as a discount after the meeting.'}
                </p>

                {/* Toolbar */}
                <div className="refund-toolbar">
                    <div className="refund-search">
                        <FiSearch className="search-icon" />
                        <input
                            type="text"
                            className="refund-search-input"
                            placeholder="Name, email, phone, reference..."
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                        />
                    </div>

                    {activeTab === 'to-refund' ? (
                        <select
                            className="refund-view-select"
                            value={view}
                            onChange={(e) => { setView(e.target.value); setPage(1); }}
                        >
                            <option value="needed">Still to refund</option>
                            <option value="all">All, including fully refunded</option>
                        </select>
                    ) : (
                        <label className="refund-toggle">
                            <input
                                type="checkbox"
                                checked={paidOnly}
                                onChange={(e) => { setPaidOnly(e.target.checked); setPage(1); }}
                            />
                            <span>Paid online only</span>
                        </label>
                    )}

                    <button type="button" className="refund-refresh-btn" onClick={refreshAll}>
                        <FiRefreshCw className={isLoading ? 'spinner' : ''} /> Refresh
                    </button>
                </div>

                {/* Table */}
                <div className="refund-table-section">
                    {isLoading ? (
                        <div className="refund-loading">
                            <div className="spinner"></div>
                            <p>Loading bookings...</p>
                        </div>
                    ) : items.length === 0 ? (
                        <div className="refund-empty">
                            <FiAlertCircle />
                            <p>
                                {activeTab === 'to-refund'
                                    ? 'Nothing is waiting for a refund.'
                                    : 'No approved bookings found.'}
                            </p>
                        </div>
                    ) : (
                        <>
                            <div className="refund-table-container">
                                <table className="refund-table">
                                    <thead>
                                        <tr>
                                            <th>Ref ID</th>
                                            <th>Client</th>
                                            <th>Date & Time</th>
                                            <th>Booking</th>
                                            <th>Payment</th>
                                            <th>Refund</th>
                                            <th>Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {items.map((item) => (
                                            <tr key={item.id}>
                                                <td className="ref-id">{item.referenceId}</td>
                                                <td>
                                                    <div className="client-info">
                                                        <strong>{item.name}</strong>
                                                        <span>{item.email}</span>
                                                        <span>{item.phone}</span>
                                                    </div>
                                                </td>
                                                <td>
                                                    <div className="datetime-info">
                                                        <span><FiCalendar /> {formatDate(item.date)}</span>
                                                        <span><FiClock /> {getTimeRange(item.time)}</span>
                                                    </div>
                                                </td>
                                                <td>{renderBookingBadge(item.status)}</td>
                                                <td>
                                                    {hasOnlinePayment(item) ? (
                                                        <div className="money-info">
                                                            <div className="money-line">
                                                                <span className="money-label">Paid</span>
                                                                <span className="money-value">{formatMoney(item.amountPaid, item.currency)}</span>
                                                            </div>
                                                            {item.amountRefunded > 0 && (
                                                                <div className="money-line">
                                                                    <span className="money-label">Refunded</span>
                                                                    <span className="money-value refunded">{formatMoney(item.amountRefunded, item.currency)}</span>
                                                                </div>
                                                            )}
                                                            <div className="money-line">
                                                                <span className="money-label">Left</span>
                                                                <span className="money-value money-left">{formatMoney(item.remaining, item.currency)}</span>
                                                            </div>
                                                            {item.couponCode && (
                                                                <span className="coupon-tag"><FiTag /> {item.couponCode}</span>
                                                            )}
                                                        </div>
                                                    ) : (
                                                        <span className="no-payment-text">No online payment</span>
                                                    )}
                                                </td>
                                                <td>{renderRefundStateBadge(item)}</td>
                                                <td>
                                                    <div className="refund-actions">
                                                        {item.canRefund && (
                                                            <button
                                                                type="button"
                                                                className="refund-btn"
                                                                onClick={() => openRefundModal(item)}
                                                                title="Issue a refund"
                                                            >
                                                                <FiRotateCcw /> Refund
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            className="refund-history-btn"
                                                            onClick={() => setDetailsItem(item)}
                                                            title="View details and refund history"
                                                        >
                                                            <FiEye />
                                                        </button>
                                                        {(item.refunds || []).length > 0 && (
                                                            <button
                                                                type="button"
                                                                className="refund-sync-btn"
                                                                onClick={() => handleSync(item)}
                                                                disabled={syncingId === item.id}
                                                                title="Check this booking's refunds with Stripe"
                                                            >
                                                                <FiRefreshCw className={syncingId === item.id ? 'spinner' : ''} /> Check status
                                                            </button>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>

                            {pagination.pages > 1 && (
                                <div className="refund-pagination">
                                    <button
                                        type="button"
                                        disabled={pagination.page === 1 || isLoading}
                                        onClick={() => setPage(pagination.page - 1)}
                                    >
                                        Previous
                                    </button>
                                    <span>Page {pagination.page} of {pagination.pages}</span>
                                    <button
                                        type="button"
                                        disabled={pagination.page === pagination.pages || isLoading}
                                        onClick={() => setPage(pagination.page + 1)}
                                    >
                                        Next
                                    </button>
                                </div>
                            )}
                        </>
                    )}
                </div>

                {/* ===== REFUND POPUP ===== */}
                <AnimatePresence>
                    {refundTarget && (
                        <motion.div
                            className="refund-modal-overlay"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={closeRefundModal}
                        >
                            <motion.div
                                className="refund-modal"
                                role="dialog"
                                aria-modal="true"
                                aria-label="Issue refund"
                                initial={{ scale: 0.9, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                exit={{ scale: 0.9, opacity: 0 }}
                                onClick={(e) => e.stopPropagation()}
                            >
                                <div className="refund-modal-header">
                                    <h3>
                                        {step === 'form' ? 'Issue Refund' : 'Confirm Refund'}
                                        <span className="refund-modal-client" title={refundTarget.name}>
                                            {refundTarget.name}
                                        </span>
                                    </h3>
                                    <button
                                        type="button"
                                        className="refund-close-btn"
                                        onClick={closeRefundModal}
                                        disabled={isIssuing}
                                        aria-label="Close"
                                    >
                                        <FiX />
                                    </button>
                                </div>

                                <div className="refund-modal-body">
                                    <div className="refund-summary-box compact">
                                        <div className="refund-summary-row">
                                            <span>Reference</span>
                                            <strong>{refundTarget.referenceId}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Appointment</span>
                                            <strong>{formatDate(refundTarget.date)}, {getTimeRange(refundTarget.time)}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Paid</span>
                                            <strong>{formatMoney(refundTarget.amountPaid, refundTarget.currency)}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Already refunded</span>
                                            <strong>{formatMoney(refundTarget.amountRefunded, refundTarget.currency)}</strong>
                                        </div>
                                        <div className="refund-summary-row highlight">
                                            <span>Can still be refunded</span>
                                            <strong>{formatMoney(refundTarget.remaining, refundTarget.currency)}</strong>
                                        </div>
                                    </div>

                                    {step === 'form' ? (
                                        <>
                                            <div className="refund-field">
                                                <label htmlFor="refund-amount">
                                                    Refund amount ({String(refundTarget.currency || 'cad').toUpperCase()})
                                                </label>
                                                <div className="refund-amount-row">
                                                    <input
                                                        id="refund-amount"
                                                        type="text"
                                                        inputMode="decimal"
                                                        value={amountInput}
                                                        onChange={(e) => { setAmountInput(e.target.value); setFormError(''); }}
                                                        placeholder="0.00"
                                                        disabled={isIssuing}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="refund-full-btn"
                                                        onClick={() => setAmountInput((remainingForModal / 100).toFixed(2))}
                                                    >
                                                        Full amount
                                                    </button>
                                                </div>
                                            </div>

                                            <div className="refund-field">
                                                <label htmlFor="refund-reason">Reason (kept for your records, not shown to the customer)</label>
                                                <textarea
                                                    id="refund-reason"
                                                    rows="2"
                                                    maxLength={300}
                                                    value={reasonInput}
                                                    onChange={(e) => { setReasonInput(e.target.value); setFormError(''); }}
                                                    placeholder="For example: booking rejected, or discount after the meeting"
                                                    disabled={isIssuing}
                                                />
                                                <span className="refund-char-count">{reasonInput.length}/300</span>
                                            </div>

                                            <p className="refund-info-note">
                                                <FiInfo /> The customer is emailed when the refund is issued.
                                            </p>
                                        </>
                                    ) : (
                                        <div className="refund-confirm-box">
                                            <p className="refund-confirm-text">
                                                You are about to refund{' '}
                                                <strong className="refund-confirm-amount">
                                                    {modalAmountCents !== null ? formatMoney(modalAmountCents, refundTarget.currency) : ''}
                                                </strong>{' '}
                                                to <strong>{refundTarget.name}</strong> ({refundTarget.email}).
                                            </p>
                                            <p className="refund-confirm-reason">
                                                <strong>Reason:</strong> {reasonInput.trim()}
                                            </p>
                                            <p className="refund-warning-note">
                                                <FiAlertTriangle /> This cannot be undone. Stripe does not return its fee on refunds.
                                            </p>
                                        </div>
                                    )}
                                </div>

                                <div className="refund-modal-footer">
                                    {formError && (
                                        <div className="refund-error" role="alert">
                                            <FiAlertCircle /> {formError}
                                        </div>
                                    )}

                                    {step === 'form' ? (
                                        <>
                                            <button
                                                type="button"
                                                className="refund-cancel-btn"
                                                onClick={closeRefundModal}
                                            >
                                                Cancel
                                            </button>
                                            <button
                                                type="button"
                                                className="refund-primary-btn"
                                                onClick={handleReview}
                                            >
                                                Review refund
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                            <button
                                                type="button"
                                                className="refund-cancel-btn"
                                                onClick={() => setStep('form')}
                                                disabled={isIssuing}
                                            >
                                                Back
                                            </button>
                                            <button
                                                type="button"
                                                className="refund-primary-btn confirm"
                                                onClick={handleIssueRefund}
                                                disabled={isIssuing}
                                            >
                                                {isIssuing ? (
                                                    <>
                                                        <span className="button-spinner"></span> Processing...
                                                    </>
                                                ) : (
                                                    'Yes, issue refund'
                                                )}
                                            </button>
                                        </>
                                    )}
                                </div>
                            </motion.div>
                        </motion.div>
                    )}
                </AnimatePresence>

                {/* ===== DETAILS / HISTORY POPUP ===== */}
                <AnimatePresence>
                    {detailsItem && (
                        <motion.div
                            className="refund-modal-overlay"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            onClick={() => setDetailsItem(null)}
                        >
                            <motion.div
                                className="refund-modal refund-details-modal"
                                role="dialog"
                                aria-modal="true"
                                aria-label="Refund details"
                                initial={{ scale: 0.9, opacity: 0 }}
                                animate={{ scale: 1, opacity: 1 }}
                                exit={{ scale: 0.9, opacity: 0 }}
                                onClick={(e) => e.stopPropagation()}
                            >
                                <div className="refund-modal-header">
                                    <h3>Payment & Refund Details</h3>
                                    <button
                                        type="button"
                                        className="refund-close-btn"
                                        onClick={() => setDetailsItem(null)}
                                        aria-label="Close"
                                    >
                                        <FiX />
                                    </button>
                                </div>

                                <div className="refund-modal-body">
                                    <div className="refund-summary-box">
                                        <div className="refund-summary-row">
                                            <span>Client</span>
                                            <strong>{detailsItem.name}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Email</span>
                                            <strong>{detailsItem.email}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Reference</span>
                                            <strong>{detailsItem.referenceId}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Appointment</span>
                                            <strong>{formatDate(detailsItem.date)}, {getTimeRange(detailsItem.time)}</strong>
                                        </div>
                                        <div className="refund-summary-row">
                                            <span>Booking status</span>
                                            <strong>{renderBookingBadge(detailsItem.status)}</strong>
                                        </div>
                                        {detailsItem.reviewedBy && (
                                            <div className="refund-summary-row">
                                                <span>Reviewed by</span>
                                                <strong>{detailsItem.reviewedBy}</strong>
                                            </div>
                                        )}
                                    </div>

                                    {hasOnlinePayment(detailsItem) ? (
                                        <div className="refund-summary-box">
                                            <div className="refund-summary-row">
                                                <span>Paid</span>
                                                <strong>{formatMoney(detailsItem.amountPaid, detailsItem.currency)}</strong>
                                            </div>
                                            {detailsItem.couponCode && (
                                                <div className="refund-summary-row">
                                                    <span>Coupon</span>
                                                    <strong>{detailsItem.couponCode}</strong>
                                                </div>
                                            )}
                                            {detailsItem.paidAt && (
                                                <div className="refund-summary-row">
                                                    <span>Paid at</span>
                                                    <strong>{formatDateTime(detailsItem.paidAt)}</strong>
                                                </div>
                                            )}
                                            <div className="refund-summary-row">
                                                <span>Refunded so far</span>
                                                <strong>{formatMoney(detailsItem.amountRefunded, detailsItem.currency)}</strong>
                                            </div>
                                            <div className="refund-summary-row highlight">
                                                <span>Can still be refunded</span>
                                                <strong>{formatMoney(detailsItem.remaining, detailsItem.currency)}</strong>
                                            </div>
                                            {detailsItem.stripePaymentIntentId && (
                                                <div className="refund-summary-row">
                                                    <span>Stripe payment ID</span>
                                                    <strong>{detailsItem.stripePaymentIntentId}</strong>
                                                </div>
                                            )}
                                        </div>
                                    ) : (
                                        <p className="refund-info-note">
                                            <FiInfo /> This booking was not paid online, so there is nothing to refund.
                                        </p>
                                    )}

                                    <h4 className="refund-history-title">Refund history</h4>
                                    {(detailsItem.refunds || []).length === 0 ? (
                                        <p className="refund-history-empty">No refunds yet.</p>
                                    ) : (
                                        <div className="refund-history-list">
                                            {detailsItem.refunds.map((r) => (
                                                <div className="refund-history-item" key={r.id}>
                                                    <div className="refund-history-top">
                                                        <strong>{formatMoney(r.amount, r.currency || detailsItem.currency)}</strong>
                                                        <span className={`refund-history-status ${r.status}`}>
                                                            {REFUND_STATUS_LABELS[r.status] || r.status}
                                                        </span>
                                                    </div>
                                                    <div className="refund-history-meta">
                                                        <span>{formatDateTime(r.createdAt)}</span>
                                                        <span>
                                                            {r.source === 'stripe_dashboard' ? 'Made in the Stripe dashboard' : 'Made in the admin panel'}
                                                            {r.refundedBy ? ` by ${r.refundedBy}` : ''}
                                                        </span>
                                                    </div>
                                                    {r.reason && <p className="refund-history-reason">{r.reason}</p>}
                                                    {r.failureReason && (
                                                        <p className="refund-history-failure">
                                                            <FiAlertTriangle /> {r.failureReason}
                                                        </p>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>

                                <div className="refund-modal-footer">
                                    {detailsItem.canRefund && (
                                        <button
                                            type="button"
                                            className="refund-primary-btn"
                                            onClick={() => {
                                                const item = detailsItem;
                                                setDetailsItem(null);
                                                openRefundModal(item);
                                            }}
                                        >
                                            <FiRotateCcw /> Refund
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        className="refund-cancel-btn"
                                        onClick={() => setDetailsItem(null)}
                                    >
                                        Close
                                    </button>
                                </div>
                            </motion.div>
                        </motion.div>
                    )}
                </AnimatePresence>
            </motion.div>
        </>
    );
};

export default AdminRefunds;