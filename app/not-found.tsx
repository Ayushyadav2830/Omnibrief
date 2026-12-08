import Link from 'next/link';

export default function NotFound() {
    return (
        <div className="auth-wrapper">
            <div className="glass-card auth-card" style={{ textAlign: 'center' }}>
                <div className="gradient-text" style={{ fontSize: '4rem', fontWeight: 800, lineHeight: 1 }}>
                    404
                </div>
                <h1 style={{ fontSize: '1.5rem', fontWeight: 700, marginTop: '1rem', marginBottom: '0.5rem' }}>
                    Page not found
                </h1>
                <p style={{ color: 'var(--text-secondary)', marginBottom: '1.75rem', fontSize: '0.95rem' }}>
                    The page you are looking for does not exist or has been moved.
                </p>
                <Link href="/" className="btn btn-primary">
                    Back to Home
                </Link>
            </div>
        </div>
    );
}
