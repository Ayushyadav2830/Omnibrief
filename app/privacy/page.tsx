import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
    title: 'Privacy Policy | OmniBrief',
    description: 'Privacy Policy for OmniBrief.',
};

export default function PrivacyPage() {
    return (
        <div className="container" style={{ maxWidth: '800px', padding: '4rem 1.5rem', minHeight: '100vh' }}>
            <div className="glass-card" style={{ padding: '2.5rem' }}>
                <h1 className="gradient-text" style={{ fontSize: '2.25rem', fontWeight: 700, marginBottom: '0.75rem' }}>
                    Privacy Policy
                </h1>
                <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '2rem' }}>
                    Note: Review with a lawyer before launch.
                </p>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                    <section>
                        <h2 style={{ color: 'var(--text-primary)', fontSize: '1.15rem', fontWeight: 600, marginBottom: '0.4rem' }}>
                            1. Information We Collect
                        </h2>
                        <p>
                            When you create an OmniBrief account, we collect your name, email address, and encrypted password.
                            Files and URLs you submit are processed to generate summaries and are stored in your account history.
                        </p>
                    </section>
                    <section>
                        <h2 style={{ color: 'var(--text-primary)', fontSize: '1.15rem', fontWeight: 600, marginBottom: '0.4rem' }}>
                            2. How We Use Information
                        </h2>
                        <p>
                            We use your information to authenticate your session, generate requested AI summaries, and protect the service against abuse.
                        </p>
                    </section>
                    <section>
                        <h2 style={{ color: 'var(--text-primary)', fontSize: '1.15rem', fontWeight: 600, marginBottom: '0.4rem' }}>
                            3. Data Retention & Deletion
                        </h2>
                        <p>
                            Uploaded temporary files are deleted immediately after processing. You may delete saved summaries from your dashboard at any time.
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
