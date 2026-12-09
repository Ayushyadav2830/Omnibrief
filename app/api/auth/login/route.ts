import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { findUserByEmail } from '@/lib/database';
import { generateToken, withPrivateNoStore } from '@/lib/auth';
import {
    consumeRateLimit,
    refundRateLimit,
    getClientIp,
} from '@/lib/rate-limit';

export const runtime = 'nodejs';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_IP_FAILURES = 20;
const MAX_EMAIL_FAILURES = 5;

function loginRateLimitResponse(reset: number) {
    const retryAfter = Math.max(1, reset - Math.floor(Date.now() / 1000));
    return withPrivateNoStore(NextResponse.json(
        {
            success: false,
            error: 'Too many failed login attempts. Please try again later.',
        },
        {
            status: 429,
            headers: { 'Retry-After': String(retryAfter) },
        }
    ));
}

const loginSchema = z.object({
    email: z.string().trim().max(254, 'Email is too long').email('Invalid email address'),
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

        // Atomic DB-backed sliding 15-minute window rate limiting (per-email and per-IP)
        const emailKey = `login:email:${normalizedEmail}`;
        const ipKey = `login:ip:${ip}`;

        const emailLimit = await consumeRateLimit(emailKey, {
            limit: MAX_EMAIL_FAILURES,
            windowMs: LOGIN_WINDOW_MS,
        });
        if (!emailLimit.success) {
            await refundRateLimit(emailKey);
            return loginRateLimitResponse(emailLimit.reset);
        }

        const ipLimit = await consumeRateLimit(ipKey, {
            limit: MAX_IP_FAILURES,
            windowMs: LOGIN_WINDOW_MS,
        });
        if (!ipLimit.success) {
            await refundRateLimit(emailKey);
            await refundRateLimit(ipKey);
            return loginRateLimitResponse(ipLimit.reset);
        }

        // Find user
        const user = await findUserByEmail(normalizedEmail);
        if (!user) {
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: 'Invalid email or password' },
                { status: 401 }
            ));
        }

        // Verify password
        const isValidPassword = await bcrypt.compare(password, user.password);
        if (!isValidPassword) {
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: 'Invalid email or password' },
                { status: 401 }
            ));
        }

        // Successful login: refund failure-tracking reservations
        await Promise.all([refundRateLimit(emailKey), refundRateLimit(ipKey)]);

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
