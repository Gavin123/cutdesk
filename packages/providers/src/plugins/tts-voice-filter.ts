import type { TtsVoiceItem, TtsVoiceSearchQuery } from '../types.js';

/** 按关键词与标签在本地预置音色目录中大小写不敏感过滤 */
export function filterPresetTtsVoices(
  voices: readonly TtsVoiceItem[],
  query?: TtsVoiceSearchQuery,
): TtsVoiceItem[] {
  const keyword = query?.keyword?.trim().toLowerCase() ?? '';
  const tag = query?.tag?.trim().toLowerCase() ?? '';

  const filtered = voices.filter((voice) => {
    const haystack = [
      voice.voiceId,
      voice.name,
      voice.description ?? '',
      ...(voice.tags ?? []),
    ]
      .join(' ')
      .toLowerCase();

    if (keyword && !haystack.includes(keyword)) return false;
    if (tag && !haystack.includes(tag)) return false;
    return true;
  });

  const copied = filtered.map((item) => ({
    ...item,
    ...(item.tags ? { tags: [...item.tags] } : {}),
  }));

  if (query?.page !== undefined || query?.pageSize !== undefined) {
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const pageSize = Math.min(50, Math.max(1, Math.floor(query.pageSize ?? (copied.length > 0 ? copied.length : 24))));
    const start = (page - 1) * pageSize;
    return copied.slice(start, start + pageSize);
  }
  return copied;
}
