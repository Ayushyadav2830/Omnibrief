import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { saveUser, findUserByEmail, DuplicateEmailError } from '@/lib/database';
import { generateToken, withPrivateNoStore } from '@/lib/auth';
import { randomUUID } from 'crypto';
import { checkRateLimit, getClientIp, createRateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const registerSchema = z.object({
    name: z.string().min(2, 'Name must be at least 2 characters'),
    email: z.string().trim().max(254, 'Email is too long').email('Invalid email address'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
});

export async function POST(request: NextRequest) {
    const ip = getClientIp(request);
    const rateLimit = await checkRateLimit(`register:${ip}`, { limit: 10, windowMs: 60 * 1000 });
    if (!rateLimit.success) {
        return withPrivateNoStore(createRateLimitResponse(rateLimit.reset));
    }

    try {
        const body = await request.json();
        const validation = registerSchema.safeParse(body);

        if (!validation.success) {
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: validation.error.errors[0].message },
                { status: 400 }
            ));
        }

        const { name, email, password } = validation.data;
        const normalizedEmail = email.trim().toLowerCase();

        // Check if user already exists
        const existingUser = await findUserByEmail(normalizedEmail);
        if (existingUser) {
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: 'An account with this email already exists.' },
                { status: 409 }
            ));
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        // Create user
        const user = {
            id: randomUUID(),
            name,
            email: normalizedEmail,
            password: hashedPassword,
            createdAt: new Date().toISOString(),
        };

        await saveUser(user);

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
        }, { status: 201 });

        // Set cookie
        response.cookies.set('token', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            maxAge: 60 * 60 * 24 * 7, // 7 days
            path: '/',
        });

        return withPrivateNoStore(response);
    } catch (error: any) {
        if (error instanceof DuplicateEmailError || error?.code === 'P2002') {
            return withPrivateNoStore(NextResponse.json(
                { success: false, error: 'An account with this email already exists.' },
                { status: 409 }
            ));
        }
        console.error('Registration error:', error);
        return withPrivateNoStore(NextResponse.json(
            { success: false, error: 'Registration failed' },
            { status: 500 }
        ));
    }
}
