// Brian everywhere (owner, 2026-11-30): ElevenLabs narration on the lesson,
// the devotional, the Sunday Letter and the liturgy, beside Codex's plan
// narration (unchanged). Real Postgres; the provider is a fake — no test ever
// reaches ElevenLabs or the Bible host.
import express from "express";
import { pino } from "pino";
import supertest from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../src/http/context.js";
import { ApiError } from "../src/http/errors.js";
import { agent, bearer, testEnv } from "./helpers/app.js";
import { closeTestPool, resetDb, testPool } from "./helpers/db.js";
import { createCongregation, createCellGroup, createEnrollment, createModule, createUser } from "./helpers/factories.js";
import { FakeAiProvider } from "../src/modules/assistant/provider.js";
import { NarrationProviderError } from "../src/modules/growth-content/narration-provider.js";
import { RedisNarrationQuota, type NarrationQuotaRedis } from "../src/modules/growth-content/narration-quota.js";
import { NarrationService } from "../src/modules/growth-content/narration-service.js";
import { registerPlanNarration } from "../src/modules/growth-content/narration-router.js";
import { registerReaderNarration } from "../src/modules/growth-content/reader-narration-router.js";
import { ReaderNarrationService } from "../src/modules/growth-content/reader-narration-service.js";
import { fitScript, naturalReferences, scriptureSafe, sentenceChunks, spokenReference } from "../src/modules/growth-content/reader-narration-text.js";
import { lessonScript } from "../src/modules/growth-content/reader-narration-scripts.js";
import { splitContentPages } from "../src/modules/curriculum/service.js";
import { readFileSync } from "node:fs";
import { LiturgyService } from "../src/modules/intelligence/liturgy.js";

// The World English Bible, as far as these tests need it. Anything else is
// "unreachable", which must leave the reference alone — never other words.
const WEB: Record<string, string> = {
  "Genesis 1:1": "In the beginning, God created the heavens and the earth.",
  "Philippians 1:6": "being confident of this very thing, that he who began a good work in you will complete it until the day of Jesus Christ.",
  "John 17:17": "Sanctify them in your truth. Your word is truth.",
  "2 Corinthians 5:17": "Therefore if anyone is in Christ, he is a new creation.",
  "Psalm 23:1": "Yahweh is my shepherd; I shall lack nothing.",
};
const passage = vi.fn(async (reference: string) => {
  const hit = WEB[reference.replace(/[–—]/g, "-")];
  if (!hit) throw new Error("Bible source unavailable");
  return hit;
});

/** RedisNarrationQuota's own atomic script, run against an in-memory store
 *  with the same semantics (both budgets, all-or-nothing, per-member key). */
function quotaRedis(): NarrationQuotaRedis & { used: Map<string, number> } {
  const used = new Map<string, number>();
  return {
    used,
    async eval(_script: string, _keys: number, ...args: string[]) {
      const [globalKey, userKey, amount, globalMax, userMax] = args as [string, string, string, string, string];
      const g = used.get(globalKey) ?? 0, u = used.get(userKey) ?? 0, n = Number(amount);
      if (g + n > Number(globalMax) || u + n > Number(userMax)) return 0;
      used.set(globalKey, g + n);
      used.set(userKey, u + n);
      return 1;
    },
  };
}

let userId: string, otherId: string, token: string, otherToken: string, cong: string;
let synthesize: ReturnType<typeof vi.fn>;
let cache: Map<string, Uint8Array>;
let quota: ReturnType<typeof quotaRedis>;

function server(opts: { userDaily?: number; injected?: boolean } = {}) {
  synthesize = vi.fn(async (text: string) => new TextEncoder().encode(`mp3:${text}`));
  cache = new Map();
  quota = quotaRedis();
  const budget = new RedisNarrationQuota(quota, 1_000_000, opts.userDaily ?? 1_000_000);
  const service = new ReaderNarrationService({
    voiceId: "voice", modelId: "model",
    synthesize: (text) => synthesize(text),
    reserve: (id, count) => budget.reserve(id, count),
    exclusive: async (_key, operation) => operation(),
    cache: { get: async (key) => cache.get(key) ?? null, put: async (key, value) => { cache.set(key, value); } },
  });
  const pool = testPool();
  const ctx = { env: testEnv(), db: { primary: pool, replica: pool }, log: pino({ level: "silent" }) } as unknown as AppContext;
  const app = express();
  app.use("/v1", registerReaderNarration(ctx, opts.injected === false ? {} : { service, passage, provider: new FakeAiProvider() }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof ApiError) res.status(error.status).json(error.toBody("test"));
    else res.status(500).json({ error: String(error) });
  });
  return supertest(app);
}

const audioOf = (body: Buffer) => body.toString("utf8");
const binary = (res: NodeJS.ReadableStream & { setEncoding(e: string): void }, cb: (e: null, b: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
};

beforeEach(async () => {
  await resetDb();
  passage.mockClear();
  cong = await createCongregation();
  const cell = await createCellGroup(cong);
  userId = (await createUser({ congregationId: cong, cellGroupId: cell, fullName: "Ada Grace" })).user_id;
  otherId = (await createUser({ congregationId: cong, cellGroupId: cell, fullName: "Ben Other", phone: "+254700000001" })).user_id;
  token = bearer({ sub: userId, role: "Student", cong });
  otherToken = bearer({ sub: otherId, role: "Student", cong });
});
afterAll(async () => { await closeTestPool(); });

describe("switch and authentication", () => {
  it("fails closed (503) when narration is not enabled — the plan switch, no new secret", async () => {
    const request = server({ injected: false });
    for (const path of ["/v1/growth/devotional/narration", "/v1/home/liturgy/narration"]) {
      const res = await request.get(path).set("Authorization", token);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("UPSTREAM_UNAVAILABLE");
    }
    // Mounted in the real app: the route answers (503), it is not a 404.
    expect((await agent().get("/v1/home/liturgy/narration").set("Authorization", token)).status).toBe(503);
    expect((await agent().post(`/v1/growth/devotional/narration/${"a".repeat(64)}/0/audio`).set("Authorization", token)).status).toBe(503);
  });

  it("requires a member token on every route", async () => {
    const request = server();
    expect((await request.get("/v1/growth/devotional/narration")).status).toBe(401);
    expect((await request.post(`/v1/home/liturgy/narration/${"a".repeat(64)}/0/audio`)).status).toBe(401);
  });
});

describe("lesson narration keeps the hard lock (§1.9)", () => {
  let entry: string, locked: string, higher: string;
  beforeEach(async () => {
    await createEnrollment(userId, 1);
    await createEnrollment(otherId, 1);
    entry = await createModule(1, 1, { title: "God & His Nature" });
    locked = await createModule(1, 2);
    higher = await createModule(2, 1);
    await testPool().query(
      `UPDATE modules SET lesson_content = $2 WHERE module_id = $1`,
      [entry, [
        "# Who Is God?",
        "The Bible opens by saying, “In the beginning God created the heaven and the earth” (Genesis 1:1 KJV).",
        "<!-- page-break -->",
        "- **John 17:17** — “Sanctify them through thy truth: thy word is truth.”",
        "",
        "God did not “start” the way we start (Exodus 3:14).",
      ].join("\n")],
    );
  });

  it("speaks the title, then the body as the reader shows it, with WEB for quoted scripture", async () => {
    const res = await server().get(`/v1/modules/${entry}/narration`).set("Authorization", token);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body.version).toMatch(/^[a-f0-9]{64}$/);
    expect(res.body.words).toEqual([
      "God & His Nature.",
      `Who Is God? The Bible opens by saying, “${WEB["Genesis 1:1"]}” (Genesis 1, verse 1).`,
      `John 17, verse 17 — “${WEB["John 17:17"]}”`,
      "God did not “start” the way we start (Exodus 3, verse 14).",
    ]);
    // Not one word of the KJV wording, nor its tag, reaches the provider.
    expect(res.body.words.join(" ")).not.toMatch(/heaven and the earth|thy truth|KJV/);
  });

  it("refuses a locked module exactly as the lesson fetch does, and never synthesizes it", async () => {
    const request = server();
    for (const id of [locked, higher]) {
      const fetch = await agent().get(`/v1/modules/${id}`).set("Authorization", token);
      const manifest = await request.get(`/v1/modules/${id}/narration`).set("Authorization", token);
      expect(fetch.status).toBe(409);
      expect(manifest.status).toBe(409);
      expect(manifest.body.error.code).toBe("GATE_LOCKED");
      expect(manifest.body.error.details).toEqual(fetch.body.error.details);
      const audio = await request.post(`/v1/modules/${id}/narration/${"a".repeat(64)}/0/audio`).set("Authorization", token);
      expect(audio.status).toBe(409);
      expect(audio.body.error.code).toBe("GATE_LOCKED");
    }
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("bills an uncached paragraph once, shares it by content, and rechecks access on a cache hit", async () => {
    const request = server();
    const manifest = (await request.get(`/v1/modules/${entry}/narration`).set("Authorization", token)).body;
    const path = `/v1/modules/${entry}/narration/${manifest.version}/1/audio`;
    const first = await request.post(path).set("Authorization", token).buffer(true).parse(binary);
    expect(first.status).toBe(200);
    expect(first.headers["content-type"]).toMatch(/^audio\/mpeg/);
    expect(first.headers["cache-control"]).toBe("private, no-store");
    expect(audioOf(first.body)).toBe(`mp3:${manifest.words[1]}`);
    // Another member at the same place hears the same cached paragraph.
    expect((await request.post(path).set("Authorization", otherToken)).status).toBe(200);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect([...cache.keys()]).toEqual([expect.stringMatching(/^reader-narration:v1:shared:[a-f0-9]{64}$/)]);
    // The lesson is withdrawn: the cached audio is no longer anyone's to hear.
    await testPool().query(`UPDATE modules SET status = 'draft' WHERE module_id = $1`, [entry]);
    const withdrawn = await request.post(path).set("Authorization", token);
    expect(withdrawn.status).toBe(404);
  });

  it("fits a long lesson to the apps' checks: at most 100 paragraphs of at most 1,200 characters, every word kept", async () => {
    const sentence = (n: number) => `Sentence ${n} keeps walking in the light that he gives to all who ask.`;
    const long = Array.from({ length: 40 }, (_, i) => sentence(i)).join(" "); // one ~2,800-character paragraph
    const body = [long, ...Array.from({ length: 260 }, (_, i) => `- Point ${i} of the lesson.`).map((l) => `${l}\n`)].join("\n");
    await testPool().query(`UPDATE modules SET lesson_content = $2 WHERE module_id = $1`, [entry, body]);
    const res = await server().get(`/v1/modules/${entry}/narration`).set("Authorization", token);
    expect(res.status).toBe(200);
    const words: string[] = res.body.words;
    expect(res.body.version).toMatch(/^[a-f0-9]{64}$/);
    expect(words.length).toBeLessThanOrEqual(100);
    expect(Math.max(...words.map((w) => w.length))).toBeLessThanOrEqual(1200);
    // Split at sentence ends, and nothing dropped.
    for (const w of words.slice(1, 4)) expect(w).toMatch(/\.$/);
    expect(words.join(" ")).toContain(sentence(39));
    expect(words.join(" ")).toContain("Point 259 of the lesson.");
  });

  it("every published Level 1 lesson fits within 100 × 1,200", async () => {
    const sql = readFileSync(new URL("../scripts/level1-foundations/seed-level1.sql", import.meta.url), "utf8");
    const titles = [...sql.matchAll(/\$NT\$([\s\S]*?)\$NT\$/g)].map((m) => m[1]);
    const bodies = [...sql.matchAll(/\$NB\$([\s\S]*?)\$NB\$/g)].map((m) => m[1]!);
    expect(bodies.length).toBeGreaterThanOrEqual(10);
    for (const [i, body] of bodies.entries()) {
      const words = await lessonScript({ title: titles[i], content_pages: splitContentPages(body) }, async (r) => `WEB ${r}.`);
      expect(words.length).toBeGreaterThan(0);
      expect(words.length).toBeLessThanOrEqual(100);
      expect(Math.max(...words.map((w) => w.length))).toBeLessThanOrEqual(1200);
    }
  });

  it("binds audio to the script version and its paragraphs", async () => {
    const request = server();
    const manifest = (await request.get(`/v1/modules/${entry}/narration`).set("Authorization", token)).body;
    const stale = await request.post(`/v1/modules/${entry}/narration/${"b".repeat(64)}/0/audio`).set("Authorization", token);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("VERSION_STALE");
    const beyond = await request.post(`/v1/modules/${entry}/narration/${manifest.version}/4/audio`).set("Authorization", token);
    expect(beyond.status).toBe(404);
    expect((await request.get(`/v1/modules/not-a-uuid/narration`).set("Authorization", token)).status).toBe(400);
    expect(synthesize).not.toHaveBeenCalled();
  });
});

describe("devotional narration", () => {
  it("speaks title, WEB verse, body and question — never the stored translation or the member's reflection", async () => {
    const { rows } = await testPool().query<{ devotional_id: string }>(
      `INSERT INTO devotionals (day_number, title, scripture_ref, scripture_text, body, reflection_prompt, is_published)
       VALUES (9999, 'Kept', 'Philippians 1:6', 'NIV: he who began a good work in you will carry it on to completion',
               'Paul says, “He who began a good work in you will carry it on” (Philippians 1:6 NIV).', 'Where has he kept you?', true)
       RETURNING devotional_id`,
    );
    await testPool().query(`INSERT INTO devotional_reflections (user_id, devotional_id, body) VALUES ($1, $2, 'My private reflection')`, [userId, rows[0]!.devotional_id]);
    const res = await server().get("/v1/growth/devotional/narration").set("Authorization", token);
    expect(res.status).toBe(200);
    expect(res.body.words).toEqual([
      "Kept.",
      "Philippians 1, verse 6.",
      "World English Bible.",
      WEB["Philippians 1:6"],
      `Paul says, “${WEB["Philippians 1:6"]}” (Philippians 1, verse 6).`,
      "Reflection.",
      "Where has he kept you?",
    ]);
    expect(res.body.words.join(" ")).not.toMatch(/carry it on|NIV|private reflection/);
  });

  it("is 404 when nothing is published", async () => {
    await testPool().query(`UPDATE devotionals SET is_published = false`);
    const res = await server().get("/v1/growth/devotional/narration").set("Authorization", token);
    expect(res.status).toBe(404);
  });
});

describe("Sunday Letter narration is the member's own", () => {
  async function letter(owner: string, scriptureRef: string | null = "Philippians 1:6"): Promise<string> {
    const { rows } = await testPool().query<{ letter_id: string }>(
      `INSERT INTO pastoral_letters (user_id, week_of, title, salutation, theme, image_key, body, scripture_ref, highlights)
       VALUES ($1, current_date, 'A week', 'Dear Ada,', 'water', 'water', 'You kept going.\n\nKeep walking.', $2,
               '{"scripture_text":"NIV words he will carry on","scripture_version":"NIV"}'::jsonb)
       RETURNING letter_id`,
      [owner, scriptureRef],
    );
    return rows[0]!.letter_id;
  }

  it("speaks salutation, paragraphs, the WEB verse and the signature", async () => {
    const id = await letter(userId);
    const res = await server().get(`/v1/me/letters/${id}/narration`).set("Authorization", token);
    expect(res.status).toBe(200);
    expect(res.body.words).toEqual([
      "Dear Ada,", "You kept going.", "Keep walking.",
      "Philippians 1, verse 6.", "World English Bible.", WEB["Philippians 1:6"],
      "With grace, Pastor Moses.",
    ]);
    expect(res.body.words.join(" ")).not.toMatch(/NIV|carry on/);
  });

  it("speaks the reference alone when WEB cannot supply the verse", async () => {
    const id = await letter(userId, "Romans 8:28");
    const res = await server().get(`/v1/me/letters/${id}/narration`).set("Authorization", token);
    expect(res.body.words.slice(-2)).toEqual(["Romans 8, verse 28.", "With grace, Pastor Moses."]);
    expect(res.body.words).not.toContain("World English Bible.");
  });

  it("is 404 to anyone else, for the script and the audio", async () => {
    const request = server();
    const id = await letter(userId);
    const own = (await request.get(`/v1/me/letters/${id}/narration`).set("Authorization", token)).body;
    expect((await request.get(`/v1/me/letters/${id}/narration`).set("Authorization", otherToken)).status).toBe(404);
    const theirs = await request.post(`/v1/me/letters/${id}/narration/${own.version}/0/audio`).set("Authorization", otherToken);
    expect(theirs.status).toBe(404);
    expect(theirs.body.error.code).toBe("NOT_FOUND");
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("caches audio per member: the same words in two letters are two entries, keyed by user id", async () => {
    const request = server();
    const mine = await letter(userId), theirs = await letter(otherId);
    const a = (await request.get(`/v1/me/letters/${mine}/narration`).set("Authorization", token)).body;
    const b = (await request.get(`/v1/me/letters/${theirs}/narration`).set("Authorization", otherToken)).body;
    expect(a.words[0]).toBe(b.words[0]);
    expect((await request.post(`/v1/me/letters/${mine}/narration/${a.version}/0/audio`).set("Authorization", token)).status).toBe(200);
    expect((await request.post(`/v1/me/letters/${theirs}/narration/${b.version}/0/audio`).set("Authorization", otherToken)).status).toBe(200);
    expect(synthesize).toHaveBeenCalledTimes(2);
    const keys = [...cache.keys()];
    expect(keys).toHaveLength(2);
    expect(keys.some((k) => k.startsWith(`reader-narration:v1:letter:user:${userId}:`))).toBe(true);
    expect(keys.some((k) => k.startsWith(`reader-narration:v1:letter:user:${otherId}:`))).toBe(true);
  });
});

describe("liturgy narration", () => {
  it("mirrors the device voice: line, charge, the verse as WEB, then its reference — cached per member", async () => {
    const request = server();
    const res = await request.get("/v1/home/liturgy/narration").set("Authorization", token);
    expect(res.status).toBe(200);
    const today = await new LiturgyService(testPool(), new FakeAiProvider()).current(cong, new Date(), userId);
    const ref = today.verse_line.reference;
    const web = WEB[ref] ?? null;
    expect(res.body.words.slice(0, 2)).toEqual([today.line.replace(/\s+/g, " ").trim(), today.charge]);
    expect(res.body.words.at(-1)).toBe(`${await spokenReference(ref)}.`);
    if (web) expect(res.body.words.at(-2)).toBe(web);
    // The stored companion text is not WEB-sourced, so it is never spoken.
    expect(res.body.words).not.toContain(today.verse_line.text);
    expect(passage).toHaveBeenCalledWith(ref);
    const audio = await request.post(`/v1/home/liturgy/narration/${res.body.version}/0/audio`).set("Authorization", token);
    expect(audio.status).toBe(200);
    expect([...cache.keys()][0]).toMatch(new RegExp(`^reader-narration:v1:liturgy:user:${userId}:[a-f0-9]{64}$`));
  });
});

describe("budgets and the provider", () => {
  beforeEach(async () => {
    await testPool().query(
      `INSERT INTO devotionals (day_number, title, body, is_published) VALUES (9999, 'Abide', $1, true)`,
      ["Stay close to him today.\n\n" + "Keep walking in the light he gives. ".repeat(3)],
    );
  });

  it("reserves every synthesis on the member's budget; an exhausted budget is 429 RATE_LIMITED", async () => {
    const request = server({ userDaily: 60 });
    const { words, version } = (await request.get("/v1/growth/devotional/narration").set("Authorization", token)).body;
    expect((await request.post(`/v1/growth/devotional/narration/${version}/1/audio`).set("Authorization", token)).status).toBe(200);
    // A cached paragraph costs nothing more.
    expect((await request.post(`/v1/growth/devotional/narration/${version}/1/audio`).set("Authorization", token)).status).toBe(200);
    expect([...quota.used.entries()].find(([k]) => k.includes(":user:"))?.[1]).toBe(words[1].length);
    const over = await request.post(`/v1/growth/devotional/narration/${version}/2/audio`).set("Authorization", token);
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe("RATE_LIMITED");
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it("a provider failure is 503 UPSTREAM_UNAVAILABLE, so the apps fall back to the device voice", async () => {
    const request = server();
    synthesize.mockRejectedValue(new NarrationProviderError("unavailable"));
    const { version } = (await request.get("/v1/growth/devotional/narration").set("Authorization", token)).body;
    const res = await request.post(`/v1/growth/devotional/narration/${version}/0/audio`).set("Authorization", token);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("UPSTREAM_UNAVAILABLE");
  });

  it("maps every failure to the same code as the plan routes", async () => {
    const outcomes = async (request: supertest.Agent | ReturnType<typeof supertest>, manifestPath: string, tok: string) => {
      const { version } = (await request.get(manifestPath).set("Authorization", tok)).body;
      return {
        stale: (await request.post(`${manifestPath}/${"c".repeat(64)}/0/audio`).set("Authorization", tok)).body.error.code,
        index: (await request.post(`${manifestPath}/${version}/99/audio`).set("Authorization", tok)).body.error.code,
      };
    };
    const plans = express();
    const planDeps = {
      authorizedDays: async () => [{ day_number: 1, locked: false, title: "A day", segments: [] }],
      passage, synthesize: vi.fn(), cache: { get: async () => null, put: async () => {} },
      exclusive: async <T>(_k: string, fn: () => Promise<T>) => fn(), reserve: async () => true, voiceId: "v", modelId: "m",
    };
    plans.use(registerPlanNarration({ env: testEnv() } as AppContext, new NarrationService(planDeps)));
    plans.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (error instanceof ApiError) res.status(error.status).json(error.toBody("test")); else res.status(500).end();
    });
    const planId = "4c5fbfa1-d7e7-4d8f-8a89-a2970a95c904";
    const plan = await outcomes(supertest(plans), `/growth/plans/${planId}/days/1/narration/word`, token);
    const reader = await outcomes(server(), "/v1/growth/devotional/narration", token);
    expect(reader).toEqual(plan);
    expect(plan).toEqual({ stale: "VERSION_STALE", index: "NOT_FOUND" });
  });
});

describe("scripture-safe text", () => {
  it("replaces quotations with detectable references by WEB, or by the reference alone", async () => {
    expect(await scriptureSafe("He said, “I AM WHO I AM” (Exodus 3:14).", passage)).toBe("He said, Exodus 3, verse 14.");
    expect(await scriptureSafe("John 17:17 says, “Sanctify them through thy truth.”", passage))
      .toBe(`John 17, verse 17 says, “${WEB["John 17:17"]}”`);
    expect(await scriptureSafe("“Thy word is truth.” — John 17:17 (KJV)", passage)).toBe(`“${WEB["John 17:17"]}” (John 17, verse 17)`);
    // A one-line quote cited against a whole chapter does not read the chapter.
    expect(await scriptureSafe("“The Lord is my shepherd” (Psalm 23).", passage)).toBe("Psalm 23.");
    expect(await scriptureSafe("“The Lord is my shepherd” (Psalm 23:1-12).", passage)).toBe("Psalm 23, verses 1 to 12.");
    // An unknown or abbreviated book is still a citation: its words are not read.
    expect(await scriptureSafe("“All things work together” (Rom. 8:28).", passage)).toBe("Rom. 8:28.");
    // Scare quotes and times are authored prose.
    expect(await scriptureSafe("Not “trying harder” at the 10:30 service.", passage)).toBe("Not “trying harder” at the 10:30 service.");
  });

  it("cuts at sentence ends and packs only past 100 paragraphs", () => {
    const text = Array.from({ length: 30 }, (_, i) => `This is sentence number ${i} of a long paragraph.`).join(" ");
    const chunks = sentenceChunks(text, 300);
    expect(chunks.every((c) => c.length <= 300 && c.endsWith("."))).toBe(true);
    expect(chunks.join(" ")).toBe(text);
    const short = Array.from({ length: 100 }, (_, i) => `Line ${i}.`);
    expect(fitScript(short)).toEqual(short);
    const many = Array.from({ length: 250 }, (_, i) => `Line ${i}.`);
    expect(fitScript(many).length).toBeLessThanOrEqual(100);
    expect(fitScript(many).join(" ")).toBe(many.join(" "));
  });

  it("reads references as words, the way plans do", async () => {
    expect(await spokenReference("Philippians 1:6")).toBe("Philippians 1, verse 6");
    expect(await naturalReferences("He fills all things (Jeremiah 23:23–24; Ephesians 4:6). In 1 John 4:4 too."))
      .toBe("He fills all things (Jeremiah 23, verses 23 to 24; Ephesians 4, verse 6). In 1 John 4, verse 4 too.");
  });
});
