import { describe, expect, it, vi } from 'vitest';
import {
  getBulkTaskErrorMessage,
  getSelectableAiMedia,
  resolveAiMediaSource,
  runBulkAiTasks,
  selectAllAiMedia,
  toggleAiMediaSelection,
} from './aiMediaGeneration';

describe('AI media bulk generation helpers', () => {
  const media = [
    { id: 'cover', type: 'image' as const },
    { id: 'detail', type: 'gif' as const },
    { id: 'demo', type: 'video' as const },
  ];

  it('only makes image media selectable for AI generation', () => {
    expect(getSelectableAiMedia(media)).toEqual([
      { id: 'cover', type: 'image' },
      { id: 'detail', type: 'gif' },
    ]);
  });

  it('toggles one selection and can select every eligible photo', () => {
    expect(toggleAiMediaSelection(['cover'], 'cover')).toEqual([]);
    expect(toggleAiMediaSelection(['cover'], 'detail')).toEqual(['cover', 'detail']);
    expect(selectAllAiMedia(media)).toEqual(['cover', 'detail']);
  });

  it('resolves a newly uploaded local file instead of sending its browser-only blob URL', async () => {
    const file = new File(['photo'], 'product.png', { type: 'image/png' });
    const readFile = vi.fn(async (value: File) => `data:${value.type};base64,encoded`);

    await expect(resolveAiMediaSource({ preview: 'blob:http://localhost/preview', file }, readFile))
      .resolves.toBe('data:image/png;base64,encoded');
    expect(readFile).toHaveBeenCalledWith(file);
  });

  it('runs each task independently and reports failures without aborting the batch', async () => {
    const states: Array<[number, string]> = [];
    const worker = vi.fn(async (id: string) => {
      if (id === 'detail') throw new Error('provider error');
      return `generated-${id}`;
    });

    const results = await runBulkAiTasks(
      ['cover', 'detail'],
      worker,
      (index, state) => states.push([index, state]),
      1,
    );

    expect(worker).toHaveBeenCalledTimes(2);
    expect(results).toEqual([
      { status: 'fulfilled', value: 'generated-cover' },
      { status: 'rejected', reason: expect.any(Error) },
    ]);
    expect(states).toEqual([
      [0, 'generating'],
      [0, 'completed'],
      [1, 'generating'],
      [1, 'failed'],
    ]);
  });

  it('extracts a useful message from provider and function errors', () => {
    expect(getBulkTaskErrorMessage(new Error('AI provider rate limit'))).toBe('AI provider rate limit');
    expect(getBulkTaskErrorMessage({ error: 'FIRECRAWL_NOT_CONFIGURED' })).toBe('FIRECRAWL_NOT_CONFIGURED');
    expect(getBulkTaskErrorMessage(null)).toBe('Error desconocido al generar esta imagen.');
  });
});
