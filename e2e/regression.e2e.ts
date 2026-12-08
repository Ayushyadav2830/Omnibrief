import { test, expect } from '@playwright/test';

test.describe('OmniBrief Regression Suite', () => {
    test('Homepage renders visible text with JavaScript disabled', async ({ browser }) => {
        const context = await browser.newContext({ javaScriptEnabled: false });
        const page = await context.newPage();
        await page.goto('/');
        await expect(page.locator('h1')).toContainText('OmniBrief');
        await expect(page.locator('body')).toContainText('Transform hours of content into instant insights');
        await context.close();
    });

    test('Login with unknown email returns 401 and does not create a user', async ({ request }) => {
        const unknownEmail = `unknown_${Date.now()}@example.com`;
        const res = await request.post('/api/auth/login', {
            data: { email: unknownEmail, password: 'Password123!' },
        });
        expect(res.status()).toBe(401);
        const body = await res.json();
        expect(body.success).toBe(false);

        // Second login attempt with a different password should still return 401 (no account created)
        const res2 = await request.post('/api/auth/login', {
            data: { email: unknownEmail, password: 'AnotherPassword!' },
        });
        expect(res2.status()).toBe(401);
    });

    test('Login with wrong password returns 401', async ({ request }) => {
        const email = `pwcheck_${Date.now()}@example.com`;
        const reg = await request.post('/api/auth/register', {
            data: { name: 'PW Check', email, password: 'CorrectPassword123!' },
        });
        expect(reg.status()).toBe(201);

        const login = await request.post('/api/auth/login', {
            data: { email, password: 'WrongPassword!' },
        });
        expect(login.status()).toBe(401);
    });

    test('Upload file > 4MB is rejected client-side without network request', async ({ page }) => {
        const email = `upload_${Date.now()}@example.com`;
        const reg = await page.request.post('/api/auth/register', {
            data: { name: 'Upload Tester', email, password: 'Password123!' },
        });
        expect(reg.status()).toBe(201);

        await page.goto('/dashboard');
        await expect(page.getByText('Max size: 4MB')).toBeVisible();

        let uploadRequested = false;
        page.on('request', (req) => {
            if (req.url().includes('/api/upload')) uploadRequested = true;
        });

        await page.locator('#file-upload').setInputFiles({
            name: 'oversized.txt',
            mimeType: 'text/plain',
            buffer: Buffer.alloc(5 * 1024 * 1024, 'a'),
        });

        await expect(page.getByText('File is too large. Maximum size is 4MB.')).toBeVisible();
        expect(uploadRequested).toBe(false);
    });

    test('/api/process-url rejects http://127.0.0.1:1/ with 400', async ({ request }) => {
        const email = `ssrf_${Date.now()}@example.com`;
        const reg = await request.post('/api/auth/register', {
            data: { name: 'SSRF Tester', email, password: 'Password123!' },
        });
        expect(reg.status()).toBe(201);

        const res = await request.post('/api/process-url', {
            data: { url: 'http://127.0.0.1:1/' },
        });
        expect(res.status()).toBe(400);
        const body = await res.json();
        expect(body.success).toBe(false);
    });

    test('Security headers exist on responses', async ({ request }) => {
        const res = await request.get('/');
        const headers = res.headers();
        expect(headers['content-security-policy']).toBeTruthy();
        expect(headers['x-frame-options']).toBe('DENY');
        expect(headers['x-content-type-options']).toBe('nosniff');
    });

    test('/api/history Cache-Control contains private and no-store', async ({ request }) => {
        const res = await request.get('/api/history');
        const cacheControl = res.headers()['cache-control'] || '';
        expect(cacheControl).toContain('private');
        expect(cacheControl).toContain('no-store');
    });
});
