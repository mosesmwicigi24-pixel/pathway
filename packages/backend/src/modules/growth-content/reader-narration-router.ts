// Brian everywhere (owner, 2026-11-30): the ElevenLabs narration Codex built
// for plans (narration-router.ts — unchanged), extended to the lesson, the
// devotional, the Sunday Letter and the liturgy. Same switch, same budgets,
// same provider, same error codes, same wire shape ({ words, version } and
// audio/mpeg). Each script is rebuilt on every call from the member's own
// authorized read, so the lesson's hard lock (§1.9) and the letter's
// ownership are the read's own checks, not a copy of them.
import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../../http/context.js";
import { authenticate } from "../../http/auth.js";
import { ApiError } from "../../http/errors.js";
import { handler, parseBody, requirePrincipal } from "../../http/http.js";
import { cacheGetSet, cacheKeys } from "../../cache.js";
import { buildAiProvider, type AiProvider } from "../assistant/provider.js";
import { AiUsageService } from "../assistant/usage.js";
import { CurriculumService } from "../curriculum/service.js";
import { MediaService } from "../media/service.js";
import { ContentIndexService } from "../intelligence/content.js";
import { LettersService } from "../intelligence/letters.js";
import { LiturgyService } from "../intelligence/liturgy.js";
import { StoryService } from "../intelligence/story.js";
import { GrowthContentService } from "./service.js";
import { worldEnglishPassage } from "./world-english-bible.js";
import { ElevenLabsNarrationProvider } from "./narration-provider.js";
import { RedisNarrationQuota } from "./narration-quota.js";
import { withNarrationLock } from "./narration-lock.js";
import { NarrationServiceError, narrationVersion } from "./narration-service.js";
import { NarrationSourceError } from "./narration-source.js";
import { ReaderNarrationService, READER_SCRIPT_LIMIT, checkedScript, type ReaderKind } from "./reader-narration-service.js";
import { devotionalScript, lessonScript, letterScript, liturgyScript } from "./reader-narration-scripts.js";
import type { Passage } from "./reader-narration-text.js";

const IdParam = z.object({ id: z.string().uuid() });
const Index = z.object({
  index: z.coerce.number().int().min(0).max(READER_SCRIPT_LIMIT - 1),
  version: z.string().regex(/^[a-f0-9]{64}$/),
});

export interface ReaderNarrationOverrides {
  /** Tests: the service wired to a provider fake, cache and quota. */
  service?: ReaderNarrationService;
  /** Tests: the World English Bible lookup (production: Codex's, cached). */
  passage?: Passage;
  /** Tests: the liturgy composer's model (production: as /home/liturgy). */
  provider?: AiProvider;
}

/** The plan router's error mapping (narration-router.ts `execute`), the same
 *  error classes to the same codes, so the apps' fallback reads one table. */
export function narrationApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof NarrationSourceError) {
    if (error.reason === "locked") return new ApiError("GATE_LOCKED", "This reading is locked");
    return new ApiError("NOT_FOUND", "Reading unavailable");
  }
  if (error instanceof NarrationServiceError && error.reason === "invalid_index") return new ApiError("NOT_FOUND", "Paragraph unavailable");
  if (error instanceof NarrationServiceError && error.reason === "stale") return new ApiError("VERSION_STALE", "This reading has changed");
  if (error instanceof NarrationServiceError && error.reason === "quota") return new ApiError("RATE_LIMITED", "Narration is unavailable right now");
  return new ApiError("UPSTREAM_UNAVAILABLE", "Narration is unavailable");
}

export function registerReaderNarration(ctx: AppContext, injected: ReaderNarrationOverrides = {}): Router {
  const router = Router();
  const auth = authenticate(ctx.env);
  const pool = ctx.db.primary;
  const { ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, ELEVENLABS_MODEL_ID,
    NARRATION_ENABLED, NARRATION_GLOBAL_DAILY_CHARACTERS, NARRATION_USER_DAILY_CHARACTERS } = ctx.env;
  const redis = ctx.redis;

  // Exactly the plan router's switch: off unless enabled, keyed and budgeted.
  let service: ReaderNarrationService | undefined = injected.service;
  if (!service && NARRATION_ENABLED === "true" && redis && ELEVENLABS_API_KEY && NARRATION_GLOBAL_DAILY_CHARACTERS && NARRATION_USER_DAILY_CHARACTERS) {
    const quota = new RedisNarrationQuota(redis, NARRATION_GLOBAL_DAILY_CHARACTERS, NARRATION_USER_DAILY_CHARACTERS);
    const provider = new ElevenLabsNarrationProvider(ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, ELEVENLABS_MODEL_ID);
    service = new ReaderNarrationService({
      voiceId: ELEVENLABS_VOICE_ID, modelId: ELEVENLABS_MODEL_ID,
      synthesize: (text) => provider.synthesize(text),
      reserve: (userId, count) => quota.reserve(userId, count),
      exclusive: (key, operation) => withNarrationLock(redis, key, operation),
      cache: {
        get: (key) => redis.getBuffer(key),
        put: async (key, bytes) => { await redis.set(key, Buffer.from(bytes), "EX", 7 * 86400); },
      },
    });
  }
  // The plan router's WEB lookup and cache key, so a passage is fetched once.
  const passage: Passage = injected.passage ?? ((reference) =>
    cacheGetSet(redis, cacheKeys.scripture(reference, "world-english-ENGWEBP", "en"), 30 * 24 * 60 * 60, () => worldEnglishPassage(reference)));

  // The members' own reads, built as their routes build them.
  const ai = injected.provider ?? ctx.aiProvider ?? buildAiProvider(ctx.env, new AiUsageService(pool).recorder());
  const curriculum = new CurriculumService(pool, redis, new MediaService(ctx.env.CLOUDINARY_URL));
  const growth = new GrowthContentService(pool);
  const letters = new LettersService(pool, ai, new StoryService(pool, ai), new ContentIndexService(pool));
  const liturgy = new LiturgyService(pool, ai);

  function configured(): ReaderNarrationService {
    if (!service) throw new ApiError("UPSTREAM_UNAVAILABLE", "Narration is unavailable");
    return service;
  }

  // `id` is the path's own validated id (lessons, letters); null otherwise.
  type Loader = (userId: string, id: string | null) => Promise<string[]>;
  const readers: Array<{ kind: ReaderKind; path: string; load: Loader }> = [
    {
      kind: "lesson", path: "/modules/:id/narration",
      // getModule IS the lesson fetch: a member below the module's level gets
      // its GATE_LOCKED, an unpublished module its NOT_FOUND.
      load: async (userId, id) => lessonScript(
        await curriculum.getModule(userId, id ?? "") as Parameters<typeof lessonScript>[0], passage),
    },
    {
      kind: "devotional", path: "/growth/devotional/narration",
      load: async (userId) => devotionalScript(
        await growth.todayDevotional(userId) as Parameters<typeof devotionalScript>[0], passage),
    },
    {
      kind: "letter", path: "/me/letters/:id/narration",
      // getOwn: another member's letter is NOT_FOUND, never forbidden.
      load: async (userId, id) => letterScript(await letters.getOwn(userId, id ?? ""), passage),
    },
    {
      kind: "liturgy", path: "/home/liturgy/narration",
      load: async (userId) => {
        const me = await pool.query<{ congregation_id: string | null }>(`SELECT congregation_id FROM users WHERE user_id = $1`, [userId]);
        return liturgyScript(await liturgy.current(me.rows[0]?.congregation_id ?? null, new Date(), userId), passage);
      },
    },
  ];

  async function authorizedScript(load: Loader, userId: string, id: string | null): Promise<string[]> {
    const words = await load(userId, id);
    if (words.length === 0) throw new NarrationSourceError("empty");
    return checkedScript(words);
  }

  for (const { kind, path, load } of readers) {
    const takesId = path.includes(":id");
    router.get(path, auth, handler(async (req, res) => {
      const id = takesId ? parseBody(IdParam, req.params).id : null;
      const userId = requirePrincipal(req).userId;
      let words: string[];
      try {
        configured();
        words = await authorizedScript(load, userId, id);
      } catch (error) { throw narrationApiError(error); }
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ words, version: narrationVersion(words) });
    }));
    router.post(`${path}/:version/:index/audio`, auth, handler(async (req, res) => {
      const id = takesId ? parseBody(IdParam, req.params).id : null;
      const { index, version } = parseBody(Index, req.params);
      const userId = requirePrincipal(req).userId;
      let bytes: Uint8Array;
      try {
        const narration = configured();
        bytes = await narration.audio(userId, kind, await authorizedScript(load, userId, id), index, version);
      } catch (error) { throw narrationApiError(error); }
      res.setHeader("Cache-Control", "private, no-store");
      res.type("audio/mpeg").send(Buffer.from(bytes));
    }));
  }
  return router;
}
