import React, { useCallback, useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';

const LOGIN_PATH = '/admin-portal/login';
const DASHBOARD_PATH = '/admin-portal/dashboard';

const clearAdminSession = () => {
    localStorage.removeItem('adminToken');
    localStorage.removeItem('adminData');
};

// Asks the backend whether the saved token is still valid
// Returns: 'checking' | 'allowed' | 'denied' | 'error'
const useAdminCheck = () => {
    const [state, setState] = useState(() =>
        localStorage.getItem('adminToken') ? 'checking' : 'denied'
    );
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const token = localStorage.getItem('adminToken');
        if (!token) {
            setState('denied');
            return;
        }

        let cancelled = false;
        setState('checking');

        (async () => {
            try {
                const res = await fetch(`${import.meta.env.VITE_API_URL}/admin/profile`, {
                    headers: { Authorization: `Bearer ${token}` }
                });

                // Invalid, expired, or the admin no longer exists
                if (res.status === 401 || res.status === 404) {
                    clearAdminSession();
                    if (!cancelled) setState('denied');
                    return;
                }

                // Server problem: do not log the admin out
                if (!res.ok) throw new Error('Profile check failed');

                const json = await res.json();
                if (!json.success || json.data?.isActive === false) {
                    clearAdminSession();
                    if (!cancelled) setState('denied');
                    return;
                }

                if (!cancelled) setState('allowed');
            } catch (error) {
                if (!cancelled) setState('error');
            }
        })();

        return () => { cancelled = true; };
    }, [attempt]);

    const retry = useCallback(() => setAttempt((n) => n + 1), []);

    return { state, retry };
};

const screenStyle = {
    minHeight: '100vh',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
    color: '#5e2690',
    textAlign: 'center',
    padding: 20
};

const CheckingScreen = () => (
    <div style={screenStyle}>
        <p>Checking your access...</p>
    </div>
);

// Wraps the admin pages: only a logged-in admin can see them
const ProtectedAdminRoute = ({ children }) => {
    const location = useLocation();
    const { state, retry } = useAdminCheck();

    // Also catches a token removed after the first check
    if (state === 'denied' || !localStorage.getItem('adminToken')) {
        return <Navigate to={LOGIN_PATH} replace state={{ from: location.pathname }} />;
    }

    if (state === 'checking') return <CheckingScreen />;

    if (state === 'error') {
        return (
            <div style={screenStyle}>
                <p>Could not reach the server. Please try again.</p>
                <button
                    type="button"
                    onClick={retry}
                    style={{
                        padding: '10px 26px',
                        border: 'none',
                        borderRadius: 999,
                        background: '#5e2690',
                        color: '#fff',
                        cursor: 'pointer'
                    }}
                >
                    Retry
                </button>
            </div>
        );
    }

    return children;
};

// Wraps the login page: a logged-in admin goes straight to the dashboard
export const GuestAdminRoute = ({ children }) => {
    const { state } = useAdminCheck();
    // Decide only once, so logging in on this page is not interrupted
    const [hadToken] = useState(() => Boolean(localStorage.getItem('adminToken')));

    if (hadToken && state === 'checking') return <CheckingScreen />;
    if (hadToken && state === 'allowed') return <Navigate to={DASHBOARD_PATH} replace />;

    return children;
};

export default ProtectedAdminRoute;