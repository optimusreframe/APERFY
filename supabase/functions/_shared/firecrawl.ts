export const FIRECRAWL_API_BASE_URL = 'https://api.firecrawl.dev/v2';

export function firecrawlUrl(path: string): string {
  return `${FIRECRAWL_API_BASE_URL}/${path.replace(/^\//, '')}`;
}

export function firecrawlError(response: Response, body: unknown): string {
  const details = typeof body === 'object' && body !== null
    ? ((body as { error?: unknown; code?: unknown }).error || (body as { code?: unknown }).code)
    : undefined;
  const message = typeof details === 'string' ? `: ${details}` : '';
  return `Firecrawl ${response.status} ${response.statusText || 'request failed'}${message}`;
}
