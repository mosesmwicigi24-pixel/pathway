import type { PlanNarrationManifest } from "./narration.js";

/** Brian everywhere: every narration manifest — a plan part, a lesson, the
 * devotional, a Sunday Letter, the liturgy — has the plan's shape, and its
 * version binds each audio request to the exact script. */
export type NarrationManifest = PlanNarrationManifest;

/** The readers narrated beside plans (GET …/narration, POST
 * …/narration/{version}/{index}/audio). */
export type NarrationReader = "lesson" | "devotional" | "letter" | "liturgy";
