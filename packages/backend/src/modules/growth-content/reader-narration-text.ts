// Brian everywhere (owner, 2026-11-30): the words a reader's narration says,
// built ONLY from the member's authorized read. Composes Codex's plan
// narration (narration-script.ts, world-english-bible.ts) and never edits it.
//
// Scripture licensing (Codex's #530 rule): no other translation's verse text
// is ever sent to the provider. A quotation with a detectable Bible reference
// is spoken as the World English Bible text of that reference, or — when WEB
// cannot supply it — as the reference alone. Authored prose passes through.
import { narrationScript } from "./narration-script.js";
import { parseWorldEnglishReference } from "./world-english-bible.js";

export type Passage = (reference: string) => Promise<string>;

/** The longest quotation (in verses) replaced by its WEB text. A one-line
 *  quote cited against a whole chapter would otherwise read the chapter. */
const INLINE_VERSE_LIMIT = 6;

// The reader's light markdown, read as iOS ListenScript.prose reads it.
const RULE = /^([-*_]\s*){3,}$/;
const TABLE_RULE = /^\|?[\s:|-]*-[\s:|-]*$/;
const IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
const LINK = /\[([^\]]+)\]\([^)]*\)/g;
const TAG = /<[^>]+>/g;
const HEADING = /^\s*#{1,6}\s+/;
const QUOTE_MARK = /^\s*>\s?/;
const LIST = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+/;
const BOLD = /(\*\*|__)(.+?)\1/g;
const ITALIC_STAR = /(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])/g;
const ITALIC_UNDERSCORE = /(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])/g;

// A Bible reference's shape. The book is a run of capitalised words; whether
// it is a real book is settled by Codex's WEB parser, never by this pattern.
const BOOK = String.raw`(?:[1-3]\s?)?[A-Z][a-z]+(?:\s+(?:of\s+)?[A-Z][a-z]+)*`;
const LOCATOR = String.raw`\d{1,3}:\d{1,3}[a-c]?(?:\s*[-–—]\s*\d{1,3}(?::\d{1,3})?)?(?:\s*,\s*\d{1,3}(?:\s*[-–—]\s*\d{1,3})?)*`;
const REF = String.raw`${BOOK}\s+${LOCATOR}`;
const OPEN = `[“"]`;
const BODY = `[^“”"\\n]{1,2000}?`;
const CLOSE = `[”"]`;
const INLINE_REF = new RegExp(REF, "g");
const VERSIONS = "NIV|ESV|KJV|NKJV|NLT|NASB|AMP|AMPC|MSG|CSB|HCSB|RSV|NRSV|NRSVUE|WEB|TPT|GNT|NET|CEV|BSB";
const VERSION_TAG = new RegExp(`\\b(?:${VERSIONS})\\b\\.?`, "g");
/** A paragraph that ends by naming a passage: "John 17:17 says:" */
const LEADS_TO_QUOTE = new RegExp(`(${REF})\\)?\\s*(?:(?:says|said|reads|declares|records|tells us|puts it)\\s*)?:\\s*$`);
/** A paragraph that is nothing but a quotation (a blockquoted verse). */
const WHOLE_QUOTE = new RegExp(`^${OPEN}(${BODY})${CLOSE}[.,;]?$`);
/** “quoted words” (Reference) — the lessons' own house style. */
const QUOTE_THEN_PAREN = new RegExp(`${OPEN}(${BODY})${CLOSE}([\\s,.;:!?]*)\\(([^()\\n]{2,160})\\)`, "g");
/** “quoted words” — Reference (KJV); the translation tag is not spoken. */
const QUOTE_THEN_DASH = new RegExp(`${OPEN}(${BODY})${CLOSE}[\\s,.;:]*[—–-]{1,2}\\s*(${REF})(?:\\s*\\((?:${VERSIONS})\\))?`, "g");
/** Reference says, “quoted words” / Reference — “quoted words” */
const REF_THEN_QUOTE = new RegExp(
  `(${REF})\\)?(?:\\s*\\((?:${VERSIONS})\\))?\\s*(?:[,:]|[—–-]{1,2})?\\s*(?:(?:says|said|reads|declares|records|tells us|puts it)\\s*[,:]?\\s*)?${OPEN}(${BODY})${CLOSE}`, "g");

/** A line of authored text as it should sound: markdown marks gone, a pause
 *  kept after a heading or a list item. Null when nothing is left. */
function speakableLine(raw: string): string | null {
  let s = raw.trim();
  if (!s || RULE.test(s) || TABLE_RULE.test(s)) return null;
  if (s.startsWith("|")) {
    s = s.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()).filter(Boolean).join(", ");
    if (s && !/[.!?]$/.test(s)) s += ".";
  }
  const pause = LIST.test(s) || HEADING.test(s);
  s = s.replace(IMAGE, "").replace(LINK, "$1").replace(TAG, " ")
    .replace(HEADING, "").replace(QUOTE_MARK, "").replace(LIST, "")
    .replace(BOLD, "$2").replace(ITALIC_STAR, "$1").replace(ITALIC_UNDERSCORE, "$1")
    .replace(/`/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(s)) return null;
  return pause ? withStop(s) : s;
}

export function withStop(s: string): string {
  return /[.!?:;"”’)]$/.test(s) ? s : `${s}.`;
}

/** Authored prose (plain text or the lessons' light markdown) as spoken
 *  paragraphs: blank lines separate paragraphs; lines inside one run on. */
export function proseParagraphs(text: string | null | undefined): string[] {
  if (!text?.trim()) return [];
  const out: string[] = [];
  for (const block of text.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    const lines = block.split("\n").map(speakableLine).filter((l): l is string => l !== null);
    const joined = lines.join(" ").replace(/\s+/g, " ").trim();
    if (joined) out.push(joined);
  }
  return out;
}

function knownBook(book: string): boolean {
  try { parseWorldEnglishReference(`${book} 1:1`); return true; } catch { return false; }
}

/** The shortest trailing run of words that names a real book ("In John" →
 *  "John"), or null. */
function trimToBook(reference: string): string | null {
  const m = /^(.*?)\s+(\d{1,3}:.*)$/.exec(reference.trim());
  if (!m) return null;
  const words = m[1]!.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const book = words.slice(i).join(" ");
    if (knownBook(book)) return `${book} ${m[2]}`;
  }
  return null;
}

/** Codex's spoken form of a reference ("Philippians 1, verse 6"), taken from
 *  narrationScript itself so plans and readers say references identically. */
export async function spokenReference(reference: string): Promise<string> {
  const [spoken] = await narrationScript([{ type: "scripture", reference, text: null }], async () => "-");
  return (spoken ?? reference).replace(/\.$/, "");
}

/** Parenthesised citation text as a reference candidate: translation tags
 *  and "see"/"cf." dropped. Null when it does not look like a reference. */
function citation(raw: string): string | null {
  const candidate = raw.replace(VERSION_TAG, "").replace(/^\s*(?:see|cf\.?)\s+/i, "").replace(/[\s,;]+$/, "").trim();
  const parts = candidate.split(";").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const shape = new RegExp(`^(?:${REF}|[A-Z][A-Za-z]*\\.?\\s+\\d{1,3}:\\d{1,3}.*)$`);
  // A whole chapter ("Psalm 23") is a citation too, when its book is real.
  const chapter = new RegExp(`^(${BOOK})\\s+\\d{1,3}$`);
  const cites = (p: string) => shape.test(p) || (chapter.test(p) && knownBook(chapter.exec(p)![1]!));
  return parts.every(cites) ? parts.join("; ") : null;
}

/** WEB text for a quotation's reference, or null when the reference is
 *  unsupported, too long for a quote, or WEB cannot be reached. */
async function quotationText(reference: string, passage: Passage): Promise<string | null> {
  let verses = 0;
  try {
    for (const selection of parseWorldEnglishReference(reference)) {
      if (!selection.verses) return null;
      verses += selection.verses.length;
    }
  } catch { return null; }
  if (verses < 1 || verses > INLINE_VERSE_LIMIT) return null;
  try {
    const text = (await passage(reference))?.replace(/\s+/g, " ").trim();
    return text || null;
  } catch { return null; }
}

interface Hit { start: number; end: number; build: () => Promise<string> }

/** Every quotation with a detectable reference becomes WEB text, or the
 *  reference alone; then every remaining reference is read as words. */
export async function scriptureSafe(paragraph: string, passage: Passage): Promise<string> {
  const hits: Hit[] = [];
  const overlaps = (start: number, end: number) => hits.some((h) => start < h.end && end > h.start);
  const replaceQuote = (reference: string, tail: string) => async () => {
    const web = await quotationText(reference, passage);
    return web ? `“${web}”${tail}` : reference;
  };
  for (const m of paragraph.matchAll(QUOTE_THEN_PAREN)) {
    const ref = citation(m[3]!);
    if (!ref || m.index === undefined) continue;
    const start = m.index, end = start + m[0].length;
    if (overlaps(start, end)) continue;
    hits.push({ start, end, build: async () => {
      const web = await quotationText(ref, passage);
      return web ? `“${web}”${m[2]}(${ref})` : `${ref}`;
    } });
  }
  for (const m of paragraph.matchAll(QUOTE_THEN_DASH)) {
    if (m.index === undefined) continue;
    const start = m.index, end = start + m[0].length;
    if (overlaps(start, end)) continue;
    const ref = trimToBook(m[2]!) ?? m[2]!;
    hits.push({ start, end, build: replaceQuote(ref, ` (${ref})`) });
  }
  for (const m of paragraph.matchAll(REF_THEN_QUOTE)) {
    if (m.index === undefined) continue;
    const ref = trimToBook(m[1]!);
    if (!ref) continue;
    // Start at the book itself, so "In John 3:16, “…”" keeps its "In".
    const start = m.index + m[1]!.length - ref.length, end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    const lead = paragraph.slice(start, end).replace(new RegExp(`${OPEN}${BODY}${CLOSE}$`), "")
      .replace(new RegExp(`\\s*\\((?:${VERSIONS})\\)`), "");
    hits.push({ start, end, build: async () => {
      const web = await quotationText(ref, passage);
      return web ? `${lead}“${web}”` : ref;
    } });
  }
  hits.sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const hit of hits) {
    out += paragraph.slice(at, hit.start) + await hit.build();
    at = hit.end;
  }
  out += paragraph.slice(at);
  return naturalReferences(out);
}

/** "as Romans 8:28 says" → "as Romans 8, verse 28 says". Only a real book
 *  counts, so "the 10:30 service" stays as it is. */
export async function naturalReferences(text: string): Promise<string> {
  const matches = [...text.matchAll(INLINE_REF)];
  let out = "";
  let at = 0;
  for (const m of matches) {
    if (m.index === undefined) continue;
    const ref = trimToBook(m[0]);
    if (!ref) continue;
    const start = m.index + m[0].length - ref.length;
    out += text.slice(at, start) + await spokenReference(ref.replace(/[–—]/g, "-"));
    at = m.index + m[0].length;
  }
  return out + text.slice(at);
}

/** A standalone verse (a devotional's, a letter's): Codex's own scripture
 *  block — the reference, "World English Bible.", the WEB text — or, when WEB
 *  cannot supply it, the reference alone. */
export async function verseParagraphs(reference: string | null | undefined, passage: Passage): Promise<string[]> {
  const ref = reference?.trim();
  if (!ref) return [];
  try {
    return await narrationScript([{ type: "scripture", reference: ref, text: null }], passage);
  } catch {
    return [`${await spokenReference(ref)}.`];
  }
}

/** One paragraph of a reader's script. `authored` text may quote scripture
 *  and is made scripture-safe; a verse built by verseParagraphs is already
 *  WEB (or a bare reference) and passes as it is. */
export interface ScriptPiece { text: string; authored: boolean }

export const authored = (texts: string[]): ScriptPiece[] => texts.map((text) => ({ text, authored: true }));
export const prepared = (texts: string[]): ScriptPiece[] => texts.map((text) => ({ text, authored: false }));

/** "John 17:17 says:" then a blockquoted verse in its own paragraph: the
 *  quotation is scripture with a detectable reference, so it becomes the WEB
 *  text — or nothing, the lead having already said the reference. */
async function quotationsAfterLeads(pieces: ScriptPiece[], passage: Passage): Promise<ScriptPiece[]> {
  const out = [...pieces];
  for (let i = 1; i < out.length; i++) {
    const lead = out[i - 1]!, quote = out[i]!;
    if (!lead.authored || !quote.authored || !WHOLE_QUOTE.test(quote.text.trim())) continue;
    const named = LEADS_TO_QUOTE.exec(lead.text.trim());
    const ref = named ? trimToBook(named[1]!) : null;
    if (!ref) continue;
    const web = await quotationText(ref, passage);
    out[i] = { text: web ? `“${web}”` : "", authored: false };
  }
  return out;
}

/** The final script: authored paragraphs made scripture-safe, then cut by
 *  Codex's own narrationScript (markdown cleanup, 1,200-character pieces). */
export async function finishScript(pieces: ScriptPiece[], passage: Passage): Promise<string[]> {
  pieces = await quotationsAfterLeads(pieces, passage);
  const blocks = [];
  for (const piece of pieces) {
    const text = piece.authored ? await scriptureSafe(piece.text, passage) : piece.text;
    // Cut at sentence ends first, so Codex's cleanup never has to cut a
    // paragraph mid-sentence (it only removes characters, never adds).
    for (const chunk of sentenceChunks(text.replace(/\s+/g, " ").trim())) blocks.push({ type: "prose" as const, text: chunk });
  }
  return fitScript(await narrationScript(blocks, passage));
}

/** The apps' manifest checks, shared with plans: at most 100 paragraphs of at
 *  most 1,200 characters (one budget reservation each). */
export const MAX_PARAGRAPHS = 100;
export const MAX_PARAGRAPH_CHARS = 1200;

/** `text` cut at sentence ends so no piece exceeds MAX_PARAGRAPH_CHARS; one
 *  sentence longer than that is cut at its last space (iOS ListenScript.chunk). */
export function sentenceChunks(text: string, max = MAX_PARAGRAPH_CHARS): string[] {
  if (!text) return [];
  if (text.length <= max) return [text];
  const out: string[] = [];
  let current = "";
  const flush = () => { if (current) out.push(current.trim()); current = ""; };
  for (const sentence of text.split(/(?<=[.!?…]["”’)]?)\s+/).filter(Boolean)) {
    let rest = sentence;
    while (rest.length > max) {
      flush();
      const cut = rest.lastIndexOf(" ", max);
      const at = cut > 0 ? cut : max;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (current && current.length + 1 + rest.length > max) flush();
    current = current ? `${current} ${rest}` : rest;
  }
  flush();
  return out.filter(Boolean);
}

/** A reading longer than 100 paragraphs keeps every word: neighbouring
 *  paragraphs are joined (never past 1,200 characters) until it fits. Only
 *  a reading too long even then — more than ~60,000 characters, about four
 *  times the longest lesson — is cut, at its first 100 paragraphs. */
export function fitScript(words: string[]): string[] {
  if (words.length <= MAX_PARAGRAPHS) return words;
  const pack = (cap: number): string[] => {
    const packed: string[] = [];
    for (const word of words) {
      const last = packed.at(-1);
      if (last !== undefined && last.length + 1 + word.length <= cap) packed[packed.length - 1] = `${last} ${word}`;
      else packed.push(word);
    }
    return packed;
  };
  // The smallest join length that fits keeps paragraphs as short as they
  // can be, so skipping back still repeats little.
  let low = 1, high = MAX_PARAGRAPH_CHARS;
  if (pack(high).length > MAX_PARAGRAPHS) return pack(high).slice(0, MAX_PARAGRAPHS);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (pack(mid).length <= MAX_PARAGRAPHS) high = mid; else low = mid + 1;
  }
  return pack(low);
}
