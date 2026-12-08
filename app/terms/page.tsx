import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
    title: 'Terms of Service | OmniBrief',
    description: 'Terms of Service for OmniBrief.',
};

export default function TermsPage() {
    return (
        <div className="container" style={{ maxWidth: '800px', padding: '4rem 1.5rem', minHeight: '100vh' }}>
            <div className="glass-card" style={{ padding: '2.5rem' }}>
                <h1 className="gradient-text" style={{ fontSize: '2.25rem', fontWeight: 700, marginBottom: '0.75rem' }}>
                    Terms of Service
                </h1>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '2rem' }}>
                    Note: Review with a lawyer before launch.
                </p>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                    <section>
                        <h2 style={{ color: 'var(--text-primary)', fontSize: '1.15rem', fontWeight: 600, marginBottom: '0.4rem' }}>
                            1. Acceptance of Terms
                        </h2>
                        <p>
                            By accessing or using OmniBrief, you agree to be bound by these Terms of Service and applicable laws.
                        </p>
                    </section>
                    <section>
                        <h2 style={{ color: 'var(--text-primary)', fontSize: '1.15rem', fontWeight: 600, marginBottom: '0.4rem' }}>
                            2. Acceptable Use
                        </h2>
                        <p>
                            You are responsible for the content you upload or link to. Do not submit unlawful content, attempt to bypass rate limits, or abuse the service.
                        </p>
                    </section>
                    <section>
                        <h2 style={{ color: 'var(--text-primary)', fontSize: '1.15rem', fontWeight: 600, marginBottom: '0.4rem' }}>
                            3. Service Availability
                        </h2>
                        <p>
                            OmniBrief is provided on an &ldquo;as is&rdquo; basis without warranties of any kind. AI-generated summaries may contain inaccuracies and should be verified.
                        </p>
                    </section>
                </div>

                <div style={{ marginTop: '2.5rem' }}>
                    <Link href="/" className="btn btn-outline">
                        Back to Home
                    </Link>
                </div>
            </div>
        </div>
    );
}
