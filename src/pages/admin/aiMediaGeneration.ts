export type AiMediaType = 'image' | 'gif' | 'video';

export interface SelectableAiMedia {
  id: string;
  type: AiMediaType;
}

export type AiTaskState = 'generating' | 'completed' | 'failed';

export function getBulkTaskErrorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  if (typeof reason === 'string' && reason.trim()) return reason;
  if (reason && typeof reason === 'object') {
    const candidate = reason as { message?: unknown; error?: unknown; code?: unknown };
    for (const value of [candidate.message, candidate.error, candidate.code]) {
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return 'Error desconocido al generar esta imagen.';
}

export async function resolveAiMediaSource(
  media: { preview: string; file?: File },
  readFile: (file: File) => Promise<string>,
): Promise<string> {
  return media.file ? readFile(media.file) : media.preview;
}

export function getSelectableAiMedia<T extends SelectableAiMedia>(media: readonly T[]): T[] {
  return media.filter((item) => item.type !== 'video');
}

export function toggleAiMediaSelection(selectedIds: readonly string[], id: string): string[] {
  return selectedIds.includes(id)
    ? selectedIds.filter((selectedId) => selectedId !== id)
    : [...selectedIds, id];
}

export function selectAllAiMedia(media: readonly SelectableAiMedia[]): string[] {
  return getSelectableAiMedia(media).map((item) => item.id);
}

export async function runBulkAiTasks<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  onState?: (index: number, state: AiTaskState) => void,
  concurrency = 2,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length || 1));
  let nextIndex = 0;

  const consume = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      onState?.(index, 'generating');
      try {
        const value = await worker(items[index], index);
        results[index] = { status: 'fulfilled', value };
        onState?.(index, 'completed');
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
        onState?.(index, 'failed');
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, consume));
  return results;
}
