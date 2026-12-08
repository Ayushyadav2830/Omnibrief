import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import {
    findUserByEmail,
    recordLoginAttempt,
    countRecentFailedLoginAttempts,
} from '@/lib/database';
import { generateToken, withPrivateNoStore } from '@/lib/auth';
import { getClientIp } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_IP_FAILURES = 20;
const MAX_EMAIL_FAILURES = 5;

const loginSchema = z.object({
    email: z.string().trim().email('Invalid email address'),
    password: z.string().min(1, 'Password is required'),
});

export async function POST(request: NextRequest) {
    const ip = getClientIp(request);

    try {
        const body = await request.json();
        const validation = loginSchema.safeParse(body);

        if (!validation.success) {
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: validation.error.errors[0].message },
                { status: 400 }
            ));
        }

        const { email, password } = validation.data;
        const normalizedEmail = email.trim().toLowerCase();

        // DB-backed sliding 15-minute window rate limiting (per-IP and per-email)
        const { ipFailures, emailFailures, retryAfterSeconds } =
            await countRecentFailedLoginAttempts(ip, normalizedEmail, LOGIN_WINDOW_MS);

        if (ipFailures >= MAX_IP_FAILURES || emailFailures >= MAX_EMAIL_FAILURES) {
            return withPrivateNoStore(NextResponse.json(
                {
                    success: false,
                    error: 'Too many failed login attempts. Please try again later.',
                },
                {
                    status: 429,
                    headers: {
                        'Retry-After': String(retryAfterSeconds),
                    },
                }
            ));
        }

        // Find user
        const user = await findUserByEmail(normalizedEmail);
        if (!user) {
            await recordLoginAttempt({ ip, email: normalizedEmail, success: false });
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: 'Invalid email or password' },
                { status: 401 }
            ));
        }

        // Verify password
        const isValidPassword = await bcrypt.compare(password, user.password);
        if (!isValidPassword) {
            await recordLoginAttempt({ ip, email: normalizedEmail, success: false });
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: 'Invalid email or password' },
                { status: 401 }
            ));
        }

        await recordLoginAttempt({ ip, email: normalizedEmail, success: true });

        // TODO: Reject unverified users with 403 once emailVerified is added to the User model.

        // Generate token
        const token = generateToken({ userId: user.id, email: user.email });

        const response = NextResponse.json({
            success: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                createdAt: user.createdAt,
            },
        });

        // Set cookie
        response.cookies.set('token', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            maxAge: 60 * 60 * 24 * 7, // 7 days
            path: '/',
        });

        return withPrivateNoStore(response);
    } catch (error) {
        console.error('Login error:', error);
        return withPrivateNoStore(NextResponse.json(
            { success: false, error: 'Login failed' },
            { status: 500 }
        ));
    }
}
