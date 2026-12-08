'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';

export default function HomePage() {
    const router = useRouter();

    const features = [
        {
            icon: '📄',
            title: 'Documents',
            desc: 'PDF, DOCX, TXT — extract key insights from any document instantly',
            gradient: 'linear-gradient(135deg, var(--primary), var(--primary-dark))',
        },
        {
            icon: '🎵',
            title: 'Audio & Video',
            desc: 'MP3, MP4, WAV — analyze meetings, podcasts, and video lectures',
            gradient: 'linear-gradient(135deg, var(--secondary), var(--secondary-dark))',
        },
        {
            icon: '🖼️',
            title: 'Images',
            desc: 'PNG, JPG, WEBP — extract insights from charts, diagrams, and screenshots',
            gradient: 'linear-gradient(135deg, var(--accent), #0d9488)',
        },
    ];

    const stats = [
        { value: '10x', label: 'Faster Processing' },
        { value: '95%', label: 'Time Saved' },
        { value: 'AI', label: 'Powered Insights' },
    ];

    return (
        <div className="home-wrapper">
            {/* Hero Section */}
            <main className="home-main">
                <div className="animate-fade-in home-container">
                    {/* Logo/Brand */}
                    <div className="hero-brand">
                        <h1 className="gradient-text hero-title">OmniBrief</h1>
                        <p className="hero-subtitle">
                            Transform hours of content into instant insights
                        </p>
                    </div>

                    {/* Feature Cards — always 3 per row */}
                    <div className="feature-grid">
                        {features.map((f) => (
                            <Link
                                href="/auth/login"
                                className="glass-card feature-card feature-card-interactive"
                                key={f.title}
                                title={`Sign In / Log In to use ${f.title}`}
                                style={{ textDecoration: 'none', color: 'inherit' }}
                            >
                                <div className="feature-icon" style={{ background: f.gradient }}>
                                    {f.icon}
                                </div>
                                <h2 className="feature-title">{f.title}</h2>
                                <p className="feature-desc">{f.desc}</p>
                            </Link>
                        ))}
                    </div>

                    {/* Notice / Service Note */}
                    <div className="service-note-banner">
                        <span className="service-note-badge">NOTE</span>
                        <span className="service-note-text">
                            Please <strong>Sign In / Log In</strong> to use these services.
                        </span>
                    </div>

                    {/* CTA Buttons */}
                    <div className="cta-row">
                        <button
                            className="btn btn-primary cta-btn"
                            onClick={() => router.push('/auth/register')}
                        >
                            Get Started Free
                        </button>
                        <button
                            className="btn btn-outline cta-btn"
                            onClick={() => router.push('/auth/login')}
                        >
                            Sign In / Log In
                        </button>
                    </div>

                    {/* Stats */}
                    <div className="stats-row">
                        {stats.map((s) => (
                            <div className="stat-item" key={s.label}>
                                <div className="stat-value gradient-text">{s.value}</div>
                                <div className="stat-label">{s.label}</div>
                            </div>
                        ))}
                    </div>
                </div>
            </main>

            {/* Footer */}
            <footer className="home-footer">
                <div className="footer-inner">
                    <span>© 2026 OmniBrief Inc.</span>
                    <span>Powered by Gemini 1.5 Flash</span>
                    <Link href="/privacy" className="footer-link">Privacy</Link>
                    <Link href="/terms" className="footer-link">Terms</Link>
                </div>
            </footer>
        </div>
    );
}
