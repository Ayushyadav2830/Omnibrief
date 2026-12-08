import type { MetadataRoute } from 'next';

export default function sitemap(): MetadataRoute.Sitemap {
    const baseUrl = 'https://omnibrief-nine.vercel.app';
    const now = new Date();
    return [
        { url: `${baseUrl}/`, lastModified: now, changeFrequency: 'weekly', priority: 1 },
        { url: `${baseUrl}/privacy`, lastModified: now, changeFrequency: 'monthly', priority: 0.5 },
        { url: `${baseUrl}/terms`, lastModified: now, changeFrequency: 'monthly', priority: 0.5 },
    ];
}
