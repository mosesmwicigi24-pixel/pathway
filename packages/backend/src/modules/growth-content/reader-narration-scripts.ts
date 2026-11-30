// What each reader's narration says, in its screen's reading order. Every
// builder takes the SAME object the member's own read returns (getModule,
// todayDevotional, getOwn, liturgy.current) — never client input — and keeps
// only the words on the page: no UI chrome, no member-private fields.
import {
  authored, finishScript, prepared, proseParagraphs, spokenReference, verseParagraphs, withStop,
  type Passage, type ScriptPiece,
} from "./reader-narration-text.js";

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/** A lesson: its title, then the body as the reader shows it — the server's
 *  own content_pages, in order (the whole lesson_content when unpaginated). */
export async function lessonScript(module: {
  title?: unknown; content_pages?: unknown; lesson_content?: unknown;
}, passage: Passage): Promise<string[]> {
  const pieces: ScriptPiece[] = [];
  const title = text(module.title);
  if (title) pieces.push(...authored([withStop(title)]));
  const pages = Array.isArray(module.content_pages)
    ? module.content_pages.map(text).filter((p): p is string => p !== null)
    : [];
  const body = pages.length ? pages : [text(module.lesson_content)].filter((p): p is string => p !== null);
  for (const page of body) pieces.push(...authored(proseParagraphs(page)));
  return finishScript(pieces, passage);
}

/** Today's devotional, in DevotionalView's order: the title, the verse (WEB),
 *  the body, then the reflection question. The stored scripture_text is
 *  another translation and is never spoken; the member's own saved
 *  reflection (my_reflection) is never read. */
export async function devotionalScript(devotional: {
  title?: unknown; scripture_ref?: unknown; body?: unknown; reflection_prompt?: unknown;
}, passage: Passage): Promise<string[]> {
  const pieces: ScriptPiece[] = [];
  const title = text(devotional.title);
  if (title) pieces.push(...authored([withStop(title)]));
  pieces.push(...prepared(await verseParagraphs(text(devotional.scripture_ref), passage)));
  pieces.push(...authored(proseParagraphs(text(devotional.body))));
  const prompt = text(devotional.reflection_prompt);
  if (prompt) pieces.push(...prepared(["Reflection."]), ...authored(proseParagraphs(prompt)));
  return finishScript(pieces, passage);
}

/** The member's own Sunday Letter: the salutation, the paragraphs, the verse
 *  (WEB, or its reference alone), and the signature. The stored
 *  scripture.text is another translation and is never spoken. */
export async function letterScript(letter: {
  salutation?: unknown; paragraphs?: unknown; scripture?: { ref?: unknown } | null; signed_by?: { name?: unknown } | null;
}, passage: Passage): Promise<string[]> {
  const pieces: ScriptPiece[] = [];
  const salutation = text(letter.salutation);
  if (salutation) pieces.push(...authored([salutation]));
  if (Array.isArray(letter.paragraphs)) {
    for (const p of letter.paragraphs) pieces.push(...authored(proseParagraphs(text(p))));
  }
  pieces.push(...prepared(await verseParagraphs(text(letter.scripture?.ref), passage)));
  pieces.push(...prepared([`With grace, ${text(letter.signed_by?.name) ?? "Nuru Place"}.`]));
  return finishScript(pieces, passage);
}

/** Today's liturgy as the device voice reads it (LiturgySpeechText.segments):
 *  the hour's line, the charge, then the companion verse — its WEB text, then
 *  its reference — or, with no companion verse, the scripture reference. */
export async function liturgyScript(liturgy: {
  line?: unknown; charge?: unknown; verse_line?: { reference?: unknown; text?: unknown } | null; scripture_ref?: unknown;
}, passage: Passage): Promise<string[]> {
  const pieces: ScriptPiece[] = [];
  const line = text(liturgy.line);
  if (line) pieces.push(...authored([line]));
  const charge = text(liturgy.charge);
  if (charge) pieces.push(...authored([charge]));
  const verseRef = text(liturgy.verse_line?.reference);
  if (text(liturgy.verse_line?.text)) {
    // The companion verse's stored words may be any translation (a personal
    // verse is model-written), so only its reference decides what is said;
    // without one, the verse is not spoken at all.
    if (verseRef) {
      let web: string | null = null;
      try { web = text(await passage(verseRef)); } catch { web = null; }
      if (web) pieces.push(...prepared([web.replace(/\s+/g, " ")]));
      pieces.push(...prepared([`${await spokenReference(verseRef)}.`]));
    }
  } else {
    const ref = text(liturgy.scripture_ref);
    if (ref) pieces.push(...prepared([`${await spokenReference(ref)}.`]));
  }
  return finishScript(pieces, passage);
}
