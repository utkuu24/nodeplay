
export function decodeSubtitle(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("windows-1254").decode(data);
  }
}

const COMMON_WORDS: Record<string, Set<string>> = {
  tr: new Set(["bir", "bu", "ve", "için", "değil", "çok", "ne", "var", "ben", "sen", "evet", "hayır", "ama", "gibi", "daha"]),
  en: new Set(["the", "and", "you", "is", "to", "of", "what", "it", "that", "this", "are", "have", "my", "we", "your"]),
};
const MIN_WORDS = 20;

export function detectSubtitleLanguage(text: string): string | null {
  const words = text.toLocaleLowerCase("tr").match(/\p{L}+/gu) ?? [];
  const [best, second] = Object.entries(COMMON_WORDS)
    .map(([language, common]) => ({ language, count: words.filter((word) => common.has(word)).length }))
    .sort((a, b) => b.count - a.count);
  const isClear = best.count >= MIN_WORDS && best.count >= words.length * 0.03 && best.count > second.count * 3;
  return isClear ? best.language : null;
}
