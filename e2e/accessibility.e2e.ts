import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

test.describe('Step 9 Accessibility & Keyboard Flow', () => {
    test('Full keyboard-only flow: login -> upload -> summary -> history -> delete', async ({ page }) => {
        test.setTimeout(90_000);

        const email = `kbd_${Date.now()}@example.com`;
        const password = 'Password123!';
        const reg = await page.request.post('/api/auth/register', {
            data: { name: 'Keyboard Tester', email, password },
        });
        expect(reg.status()).toBe(201);

        // Clear auth cookie from API registration so we test the real login flow
        await page.context().clearCookies();

        if (process.env.CI) {
            const mockItems: Array<{
                id: string;
                userId: string;
                fileName: string;
                fileType: string;
                fileSize: number;
                summary: string;
                keyPoints: string[];
                createdAt: string;
                processingTime: number;
            }> = [];

            await page.route('**/api/upload', async (route) => {
                const item = {
                    id: '00000000-0000-4000-8000-000000000001',
                    userId: '00000000-0000-4000-8000-000000000002',
                    fileName: 'keyboard-sample.txt',
                    fileType: 'document',
                    fileSize: 102,
                    summary: 'OmniBrief summarizes documents, audio, video, and images into clear key points and executive summaries.',
                    keyPoints: ['Supports documents, audio, video, and images'],
                    createdAt: new Date().toISOString(),
                    processingTime: 120,
                };
                mockItems.unshift(item);
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ success: true, summary: item }),
                });
            });

            await page.route('**/api/history', async (route) => {
                if (route.request().method() === 'GET') {
                    await route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        body: JSON.stringify({ success: true, summaries: mockItems }),
                    });
                    return;
                }
                await route.continue();
            });

            await page.route('**/api/history/*', async (route) => {
                if (route.request().method() === 'DELETE') {
                    const id = route.request().url().split('/').pop();
                    const idx = mockItems.findIndex((item) => item.id === id);
                    if (idx !== -1) mockItems.splice(idx, 1);
                    await route.fulfill({
                        status: 200,
                        contentType: 'application/json',
                        body: JSON.stringify({ success: true }),
                    });
                    return;
                }
                await route.continue();
            });
        }

        await page.goto('/auth/login');

        // Tab to email input
        for (let i = 0; i < 10; i++) {
            await page.keyboard.press('Tab');
            const isEmail = await page.evaluate(() => document.activeElement?.getAttribute('type') === 'email');
            if (isEmail) break;
        }
        await expect(page.locator('input[type="email"]')).toBeFocused();
        await page.keyboard.type(email);

        // Tab to password input
        await page.keyboard.press('Tab');
        await expect(page.locator('input[type="password"]')).toBeFocused();
        await page.keyboard.type(password);

        // Submit with Enter and wait for /dashboard
        await Promise.all([
            page.waitForURL('**/dashboard'),
            page.keyboard.press('Enter'),
        ]);
        await expect(page.getByText('Max size: 4MB')).toBeVisible();

        // Tab to #file-upload input and trigger file chooser with Space
        for (let i = 0; i < 15; i++) {
            await page.keyboard.press('Tab');
            const isFileInput = await page.evaluate(() => document.activeElement?.id === 'file-upload');
            if (isFileInput) break;
        }
        await expect(page.locator('#file-upload')).toBeFocused();

        const [fileChooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.keyboard.press('Space'),
        ]);
        await fileChooser.setFiles({
            name: 'keyboard-sample.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from(
                'OmniBrief summarizes documents, audio, video, and images into clear key points and executive summaries.'
            ),
        });

        // Tab to "Summarize Now" button and press Enter
        for (let i = 0; i < 10; i++) {
            await page.keyboard.press('Tab');
            const text = await page.evaluate(() => document.activeElement?.textContent?.trim());
            if (text === 'Summarize Now') break;
        }
        await expect(page.getByRole('button', { name: 'Summarize Now' })).toBeFocused();
        await page.keyboard.press('Enter');

        // Wait for summary result
        await expect(page.getByRole('heading', { name: 'Analysis Result' })).toBeVisible({ timeout: 60_000 });

        // Tab/Shift+Tab to History tab and press Enter
        const historyBtn = page.getByRole('button', { name: /History/i });
        await historyBtn.focus();
        await expect(historyBtn).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page.getByText('keyboard-sample.txt')).toBeVisible();

        // Tab to Delete button, accept confirm dialog, and press Enter
        for (let i = 0; i < 10; i++) {
            await page.keyboard.press('Tab');
            const text = await page.evaluate(() => document.activeElement?.textContent?.trim());
            if (text?.includes('Delete')) break;
        }
        const deleteBtn = page.getByRole('button', { name: /Delete/i }).first();
        await expect(deleteBtn).toBeFocused();

        page.once('dialog', (dialog) => dialog.accept());
        await page.keyboard.press('Enter');

        await expect(page.getByText('History is empty')).toBeVisible({ timeout: 10_000 });
    });

    test('axe-core accessibility check on /, /auth/login, and /dashboard', async ({ page }) => {
        // 1. Homepage /
        await page.goto('/');
        const homeResults = await new AxeBuilder({ page }).analyze();
        expect(homeResults.violations, JSON.stringify(homeResults.violations, null, 2)).toEqual([]);

        // 2. /auth/login
        await page.goto('/auth/login');
        const loginResults = await new AxeBuilder({ page }).analyze();
        expect(loginResults.violations, JSON.stringify(loginResults.violations, null, 2)).toEqual([]);

        // 3. Authenticated /dashboard
        const email = `axe_${Date.now()}@example.com`;
        const reg = await page.request.post('/api/auth/register', {
            data: { name: 'Axe Tester', email, password: 'Password123!' },
        });
        expect(reg.status()).toBe(201);

        await page.goto('/dashboard');
        await expect(page.getByText('Max size: 4MB')).toBeVisible();
        const dashResults = await new AxeBuilder({ page }).analyze();
        expect(dashResults.violations, JSON.stringify(dashResults.violations, null, 2)).toEqual([]);
    });
});
