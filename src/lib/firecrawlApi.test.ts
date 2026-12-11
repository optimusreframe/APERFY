import { describe, expect, it } from 'vitest';
import { firecrawlUrl } from '../../supabase/functions/_shared/firecrawl';

describe('Firecrawl API contract', () => {
  it('uses the current v2 API for scrape and search calls', () => {
    expect(firecrawlUrl('/scrape')).toBe('https://api.firecrawl.dev/v2/scrape');
    expect(firecrawlUrl('/search')).toBe('https://api.firecrawl.dev/v2/search');
  });
});
