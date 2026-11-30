// Brian everywhere: one paragraph of a reader's narration as audio. The same
// rules as Codex's plan NarrationService (narration-service.ts, unchanged):
// the authorized script is reloaded on EVERY call, including cache hits; the
// version binds the request to that exact script; only an uncached paragraph
// reserves budget; concurrent misses coalesce behind one lock. What differs is
// the cache key: a letter or a liturgy is personal, so its key carries the
// member's id and no other member's request can ever be served it.
import { createHash } from "node:crypto";
import { NarrationServiceError, narrationVersion } from "./narration-service.js";

export type ReaderKind = "lesson" | "devotional" | "letter" | "liturgy";

/** Readers whose words are the member's own and must never be shared. */
export const PERSONAL_READERS: ReadonlySet<ReaderKind> = new Set(["letter", "liturgy"]);

/** The plans' limit, which the apps check: a long lesson is fitted to it by
 *  fitScript (reader-narration-text.ts) before it gets here. */
export const READER_SCRIPT_LIMIT = 100;

export interface ReaderNarrationDependencies {
  synthesize(text: string): Promise<Uint8Array>;
  cache: { get(key: string): Promise<Uint8Array | null>; put(key: string, value: Uint8Array): Promise<void> };
  exclusive<T>(key: string, operation: () => Promise<T>): Promise<T>;
  // The same distributed, atomic RedisNarrationQuota the plans use.
  reserve(userId: string, characters: number): Promise<boolean>;
  voiceId: string;
  modelId: string;
}

/** The audio cache key for one paragraph. Shared readers (lessons, the
 *  devotional) share by content, as plans do; personal readers add the
 *  member's id, so identical words in two members' letters are two entries. */
export function readerAudioKey(kind: ReaderKind, userId: string, voiceId: string, modelId: string, text: string): string {
  const digest = createHash("sha256").update(JSON.stringify([voiceId, modelId, text])).digest("hex");
  return PERSONAL_READERS.has(kind)
    ? `reader-narration:v1:${kind}:user:${userId}:${digest}`
    : `reader-narration:v1:shared:${digest}`;
}

export function checkedScript(script: string[]): string[] {
  if (script.length === 0 || script.length > READER_SCRIPT_LIMIT) throw new NarrationServiceError("too_large");
  return script;
}

export class ReaderNarrationService {
  constructor(private readonly deps: ReaderNarrationDependencies) {}

  /** `script` must be the authorized script just loaded for THIS member on
   *  THIS request; the caller never passes cached or client-supplied words. */
  async audio(userId: string, kind: ReaderKind, script: string[], index: number, version: string): Promise<Uint8Array> {
    checkedScript(script);
    if (version !== narrationVersion(script)) throw new NarrationServiceError("stale");
    if (!Number.isSafeInteger(index) || index < 0 || index >= script.length) throw new NarrationServiceError("invalid_index");
    const text = script[index];
    if (!text) throw new NarrationServiceError("invalid_index");
    const key = readerAudioKey(kind, userId, this.deps.voiceId, this.deps.modelId, text);
    const cached = await this.deps.cache.get(key);
    if (cached?.byteLength) return cached;
    return this.deps.exclusive(key, async () => {
      const afterLock = await this.deps.cache.get(key);
      if (afterLock?.byteLength) return afterLock;
      if (!await this.deps.reserve(userId, text.length)) throw new NarrationServiceError("quota");
      const audio = await this.deps.synthesize(text);
      if (!audio.byteLength) throw new Error("Narration returned empty audio");
      await this.deps.cache.put(key, audio);
      return audio;
    });
  }
}
