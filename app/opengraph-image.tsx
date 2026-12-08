import { ImageResponse } from 'next/og';

export const runtime = 'edge';
export const alt = 'OmniBrief — AI-Powered Instant Summaries';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default function OpenGraphImage() {
    return new ImageResponse(
        (
            <div
                style={{
                    width: '100%',
                    height: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'linear-gradient(135deg, #020617 0%, #0f172a 60%, #1e1b4b 100%)',
                    color: '#f8fafc',
                    fontFamily: 'sans-serif',
                    padding: '60px',
                    textAlign: 'center',
                }}
            >
                <div
                    style={{
                        fontSize: 84,
                        fontWeight: 800,
                        letterSpacing: '-0.03em',
                        background: 'linear-gradient(135deg, #818cf8, #f472b6)',
                        backgroundClip: 'text',
                        color: 'transparent',
                        marginBottom: '24px',
                    }}
                >
                    OmniBrief
                </div>
                <div
                    style={{
                        fontSize: 34,
                        color: '#cbd5e1',
                        maxWidth: '860px',
                        lineHeight: 1.4,
                    }}
                >
                    Transform hours of content into instant insights
                </div>
            </div>
        ),
        { ...size }
    );
}
