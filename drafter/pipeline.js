// pipeline.js — drafting engine (vault-only, persona-driven)
// Uses Claude Code in headless mode (`claude -p`), authenticated with your
// Claude Pro subscription. No Anthropic API key required.
// Images: HuggingFace FLUX.1-schnell → Cloudflare Workers AI SDXL (fallback on 402) → prompts.md
// Output: final per-platform content + images written into the Obsidian vault.
// You review and copy-paste / publish manually — no external posting integrations.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";

const exec = promisify(execFile);

const HF_TOKEN = process.env.HF_TOKEN;
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_API_TOKEN = process.env.CF_API_TOKEN;
const DEVTO_API_KEY = process.env.DEVTO_API_KEY;
const IDEAS_DIR = process.env.IDEAS_DIR || "/vault/Content/Ideas";
const DRAFTS_DIR = process.env.DRAFTS_DIR || "/vault/Content/Drafts";
const ANALYTICS_DIR = process.env.ANALYTICS_DIR || "/vault/Analytics";
const LOGS_DIR = process.env.LOGS_DIR || "/vault/Logs";

// Persona file: describes who you are, your audience, your voice.
// Copy persona.example.md → <vault>/Config/persona.md and fill it in.
const PERSONA_FILE = process.env.PERSONA_FILE || "/vault/Config/persona.md";

// Separates publish-ready content from posting guidance within each channel
// file. The Telegram bot splits on this to send the post and its tips as
// separate messages; in Obsidian it renders as a labelled section.
export const TIPS_DELIMITER = "\n\n---\n\n## 💡 Tips & suggestions\n\n";
// Separates individual X posts within x-posts.md
export const X_POST_DELIMITER = "\n\n---\n\n";

// Fixed formatting rules prepended to every prompt alongside the persona.
const CONTENT_RULES = `CRITICAL CONTENT RULES:
- Every content field must contain ONLY final, publish-ready text.
- Do NOT use em dashes (—) or en dashes (–) anywhere in the content. Use a comma, a normal space, or a regular hyphen (-) instead.
- Never write "Here's your post:", "Draft:", "Suggested:", or any meta-framing inside a content field.
- No placeholder text, no [INSERT X HERE], no inline instructions of any kind.
- All suggestions, SEO notes, and posting tips go ONLY in the "_notes" field.
- Return ONLY valid JSON. No preamble, no markdown fences around the JSON itself.`;

// Persona is loaded once and cached for the process lifetime.
let personaCache = null;
async function loadVoice() {
  if (!personaCache) {
    try {
      personaCache = (await fs.readFile(PERSONA_FILE, "utf8")).trim();
    } catch {
      personaCache = `You are a thought leader drafting publish-ready content.
Voice: practitioner tone, technical depth over hype, minimal emojis.
LinkedIn posts end with a question to drive comments.`;
    }
  }
  return `${personaCache}\n\n${CONTENT_RULES}`;
}

// Fast pipeline (daily): LinkedIn + X posts + Instagram reels — Sonnet is enough
const FAST_MODEL = { model: "claude-sonnet-4-6", timeout: 300_000 };
// Slow pipeline (Mon/Thu/Sat): long-form synthesis across the week's ideas — needs Opus
const SLOW_MODEL = { model: "claude-opus-4-8", timeout: 600_000 };
// B-roll: Claude Haiku converts a visual description into a landscape video config
const BROLL_MODEL = { model: "claude-haiku-4-5-20251001", timeout: 60_000 };

const SLOW_SCHEDULE_DAYS = new Set([1, 4, 6]); // Mon=1, Thu=4, Sat=6
const SLOW_LOOKBACK_DAYS = 7;                   // how far back to gather ideas for synthesis
const SLOW_SCHEDULE_HOUR = 9;                    // 9 AM (server local time)

// Image dimensions. We generate a small shared set rather than one per channel:
//   shared       — one hero image reused across all social posts + dev.to cover
//   devto_inline — extra images for the long-form dev.to article body
const IMG_SIZES = {
  shared:       [1280, 720],
  devto_inline: [1000, 600],
};

// ── Image generation: HF FLUX → CF SDXL → fail (caller logs + skips) ────
async function generateImage(prompt, platform, index, imgDir) {
  const [w, h] = IMG_SIZES[platform] || [1200, 675];
  const imgPath = path.join(imgDir, `${platform}-${index}.png`);

  if (HF_TOKEN) {
    const res = await fetch(
      "https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${HF_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ inputs: prompt, parameters: { width: w, height: h } }),
      }
    );
    if (res.ok) {
      await fs.writeFile(imgPath, Buffer.from(await res.arrayBuffer()));
      return imgPath;
    }
    const errText = await res.text();
    if (res.status !== 402) throw new Error(`HF API HTTP ${res.status}: ${errText}`);
    console.log(`HF credits exhausted for ${platform}-${index}, trying Cloudflare…`);
  }

  if (CF_ACCOUNT_ID && CF_API_TOKEN) {
    const cw = Math.round(w / 8) * 8;
    const ch = Math.round(h / 8) * 8;
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/stabilityai/stable-diffusion-xl-base-1.0`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${CF_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, width: cw, height: ch }),
      }
    );
    if (!res.ok) throw new Error(`CF API HTTP ${res.status}: ${await res.text()}`);
    await fs.writeFile(imgPath, Buffer.from(await res.arrayBuffer()));
    return imgPath;
  }

  throw new Error("No image provider available — HF credits exhausted and CF credentials not configured");
}

async function generateAllImages(imagePrompts, outDir) {
  const imgDir = path.join(outDir, "images");
  await fs.mkdir(imgDir, { recursive: true });

  const lines = Object.entries(imagePrompts).map(([p, prompts]) => {
    const arr = Array.isArray(prompts) ? prompts : [prompts];
    return `## ${p}\n${arr.map((pr, i) => `### Image ${i + 1}\n${pr}`).join("\n\n")}`;
  }).join("\n\n");
  await fs.writeFile(path.join(imgDir, "prompts.md"),
    `# Image prompts\nPaste each into ChatGPT, Midjourney, or any image generator.\n\n${lines}`);

  if (!HF_TOKEN && (!CF_ACCOUNT_ID || !CF_API_TOKEN)) {
    console.log("No image provider configured — prompts saved to images/prompts.md");
    return {};
  }

  const results = {};
  for (const [platform, prompts] of Object.entries(imagePrompts)) {
    const arr = Array.isArray(prompts) ? prompts : [prompts];
    results[platform] = [];
    for (let i = 0; i < arr.length; i++) {
      try {
        const imgPath = await generateImage(arr[i], platform, i, imgDir);
        results[platform].push(imgPath);
        console.log(`Image generated: ${platform}-${i}`);
      } catch (e) {
        results[platform].push(null);
        console.error(`Image generation failed for ${platform}[${i}]: ${e.message}`);
      }
    }
  }
  return results;
}

// ── Load analytics from vault (all files in Analytics folder) ─────────────
async function loadAnalytics() {
  const TEXT_EXTS = new Set([".md", ".txt", ".csv", ".json", ".tsv"]);
  try {
    const files = await fs.readdir(ANALYTICS_DIR);
    const parts = [];
    for (const file of files) {
      if (!TEXT_EXTS.has(path.extname(file).toLowerCase())) continue;
      try {
        const raw = await fs.readFile(path.join(ANALYTICS_DIR, file), "utf8");
        const text = raw.replace(/\0/g, "").replace(/[\x01-\x08\x0B\x0C\x0E-\x1F]/g, "");
        parts.push(`=== ${file} ===\n${text.slice(0, 5000)}`);
      } catch { /* skip unreadable */ }
    }
    return parts.join("\n\n");
  } catch {
    return "";
  }
}

// ── Claude Code headless call — shared low-level helper ──────────────────
async function callClaude(prompt, { model, timeout }) {
  const claudeArgs = ["-p", prompt, "--output-format", "json", "--max-turns", "3", "--model", model];
  const execOpts = { maxBuffer: 10 * 1024 * 1024, timeout };
  let stdout;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      ({ stdout } = await exec("claude", claudeArgs, execOpts));
      break;
    } catch (e) {
      const detail = (e.stderr?.trim() || e.message.split("\n")[0]).slice(0, 300);
      console.error(`Claude attempt ${attempt} failed: ${detail}`);
      if (attempt === 2) throw new Error(`Claude failed: ${detail}`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  const envelope = JSON.parse(stdout);
  const text = (envelope.result ?? "").replace(/```json|```/g, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error(`No JSON object in Claude response: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start, end + 1));
}

// ── Fast draft: LinkedIn + X posts (3-5) + Instagram reels (3) ──────────
async function claudeFastDraft(context, analytics = "") {
  const voice = await loadVoice();
  const analyticsSection = analytics
    ? `\nPerformance analytics — use to align topic, tone, and format with what resonates:\n${analytics}\n`
    : "";

  const prompt = `${voice}
${analyticsSection}
Source material:
${context}

Return a single JSON object with exactly these keys:
{
  "linkedin": "final LinkedIn post ≤1300 chars — strong hook on line 1, 2-3 practitioner takeaways, closing question, then 3-5 relevant hashtags on the final line (hashtags ARE part of the post)",
  "linkedin_tips": "1-2 lines: best time to post and any format note",
  "x_posts": ["post 1 (≤280 chars, standalone)", "post 2", "post 3", "post 4 (optional)", "post 5 (optional)"],
  "x_tips": "best time to post, 1-2 hashtags to append",
  "reels": [
    { "config": { "music": "contemplative", "captionPosition": "bottom", "voice": "bm_george", "orientation": "portrait" }, "scenes": [ { "text": "≤25 word narration", "searchTerms": ["keyword1", "keyword2"] } ] },
    { "config": { "music": "excited", "captionPosition": "bottom", "voice": "bm_george", "orientation": "portrait" }, "scenes": [ { "text": "≤25 word narration", "searchTerms": ["keyword1", "keyword2"] } ] },
    { "config": { "music": "hopeful", "captionPosition": "bottom", "voice": "bm_george", "orientation": "portrait" }, "scenes": [ { "text": "≤25 word narration", "searchTerms": ["keyword1", "keyword2"] } ] }
  ],
  "reels_tips": "1-2 lines: caption ideas for Instagram Reels and YouTube Shorts",
  "image_prompts": { "shared": ["one bold illustrative professional hero image (1280x720), no text overlays — used for LinkedIn and X posts"] },
  "_notes": "## Analytics Insights\\n...\\n## Cross-links & References\\n..."
}

Rules for x_posts: return 3-5 standalone posts each exploring a DIFFERENT angle of the idea (core assertion, counterpoint, practical tip, data angle, contrarian take). Each ≤280 chars. Each schedulable independently throughout the day. No thread markers.
Rules for reels: return exactly 3 reel configs. Each has 4-6 scenes with a different hook and angle. Each scene.text is ≤25 words of exact spoken narration only (no stage directions). First scene = strong hook. Last scene = CTA. Vary music across the 3. music MUST be one of: sad, melancholic, happy, excited, chill, uneasy, angry, dark, hopeful, contemplative, funny/quirky, euphoric/high — no other values accepted.`;

  return callClaude(prompt, FAST_MODEL);
}

// ── Slow draft: synthesis of the week's ideas into dev.to + YouTube + Reddit
async function claudeSlowDraft(ideasContext, analytics = "") {
  const voice = await loadVoice();
  const analyticsSection = analytics ? `\nPerformance analytics:\n${analytics}\n` : "";

  const prompt = `${voice}
${analyticsSection}
The following ideas were drafted this week. Synthesize them into long-form content that draws on the common threads and insights across all of them:

${ideasContext}

Return a single JSON object with exactly these keys:
{
  "devto": "complete publish-ready dev.to article in Markdown — H1 title, then immediately ![Cover Image](images/shared-0.png) as the hero, engaging intro paragraph, H2 sections with full explanatory paragraphs (not bullet lists), embed ![section image](images/devto_inline-0.png) at the first natural visual break and ![section image](images/devto_inline-1.png) at a second, real code examples where relevant, conclusion with 3 key takeaways. Minimum 800 words. No placeholders.",
  "devto_tips": "up to 4 dev.to tags and 3-5 SEO keywords",
  "youtube": "complete YouTube video script in Markdown — Hook (first 30 sec, spoken word), Intro, numbered H2 sections with full spoken dialogue (not bullet points), B-roll cues formatted as [B-roll: visual description] (e.g. [B-roll: data center aisle lit in blue]), Outro with CTA and subscribe reminder. Minimum 1000 words.",
  "youtube_tips": "2 title options, thumbnail text idea, best publish time",
  "reddit": { "title": "punchy Reddit post title", "body": "conversational body, light markdown, invites discussion" },
  "reddit_tips": "2-3 subreddits (with r/ prefix) and a framing note",
  "image_prompts": { "shared": ["bold illustrative dev.to cover image (1280x720), no text overlays"], "devto_inline": ["inline image for first major article section", "inline image for second major article section"] },
  "_notes": "## Ideas Synthesized\\n<bullet list of titles>\\n## Common Theme\\n<1-2 sentences on the unifying thread>\\n## SEO Notes\\n..."
}`;

  return callClaude(prompt, SLOW_MODEL);
}

// ── Run log: prepend a Markdown entry to Logs/pipeline.md in the vault ───
function cleanError(msg) {
  if (msg.includes("error_max_turns")) return "Claude hit max turns limit";
  if (msg.includes("error_max_context")) return "Claude context limit exceeded";
  if (msg.includes("No JSON object")) return "Claude returned invalid JSON";
  const subtype = msg.match(/"subtype":"([^"]+)"/)?.[1];
  if (subtype) return `Claude error: ${subtype}`;
  return msg.slice(0, 120);
}

async function writeRunLog(processed) {
  try {
    await fs.mkdir(LOGS_DIR, { recursive: true });
    const logFile = path.join(LOGS_DIR, "pipeline.md");
    const now = new Date();
    const ts = now.toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const lines = [`## ${ts}`, ""];
    if (!processed.length) {
      lines.push("No new ideas found — run was empty.");
    } else {
      for (const r of processed) {
        const title = r.file.replace(/\.md$/, "");
        if (r.error) {
          lines.push(`- **${title}** — ❌ ${cleanError(r.error)}`);
        } else {
          const channels = r.channels?.length ? r.channels.join(", ") : "none";
          const imgs = r.images_generated > 0 ? ` | ${r.images_generated} images` : "";
          lines.push(`- **${title}** — ✅ drafted: ${channels}${imgs}`);
        }
      }
    }
    lines.push("", "---", "");
    const entry = lines.join("\n");
    let existing = "";
    try { existing = await fs.readFile(logFile, "utf8"); } catch { /* first run */ }
    await fs.writeFile(logFile, entry + existing);
  } catch (e) {
    console.error(`Failed to write run log: ${e.message}`);
  }
}

// ── Create a new idea note from raw text (used by Telegram/Discord bots) ──
export async function createIdeaFromText(text) {
  const trimmed = text.trim();
  const firstLine = trimmed.split("\n")[0].trim();
  const rawTitle = firstLine.length <= 80 ? firstLine : firstLine.split(/\s+/).slice(0, 8).join(" ");
  let base = rawTitle.replace(/[<>:"/\\|?*\n\r]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!base) base = "Idea";

  await fs.mkdir(IDEAS_DIR, { recursive: true });
  let slug = base;
  let file = `${slug}.md`;
  try {
    await fs.access(path.join(IDEAS_DIR, file));
    slug = `${base} ${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}`;
    file = `${slug}.md`;
  } catch { /* name is free */ }

  const content = matter.stringify(trimmed, { status: "idea" });
  await fs.writeFile(path.join(IDEAS_DIR, file), content);
  return { file, slug, path: path.join(IDEAS_DIR, file) };
}

// ── Run guards: one run at a time per pipeline ────────────────────────────
let fastRunning = false;
let slowRunning = false;

export function isPipelineRunning() { return fastRunning; }
export function isSlowPipelineRunning() { return slowRunning; }

export async function runPipelineLocked() {
  if (fastRunning) return { skipped: true };
  fastRunning = true;
  try { return await processFastIdeas(); }
  finally { fastRunning = false; }
}

export async function runSlowPipeline() {
  if (slowRunning) return { skipped: true };
  slowRunning = true;
  try { return await processSynthesis(); }
  finally { slowRunning = false; }
}

// ── Status/query helpers ──────────────────────────────────────────────────

export async function listPendingIdeas() {
  try {
    const files = (await fs.readdir(IDEAS_DIR)).filter(f => f.endsWith(".md"));
    const pending = [];
    for (const file of files) {
      const note = matter(await fs.readFile(path.join(IDEAS_DIR, file), "utf8"));
      if ((note.data.status ?? "").toLowerCase() === "idea") pending.push(file.replace(/\.md$/, ""));
    }
    return pending;
  } catch { return []; }
}

export async function readRunLogHead(maxEntries = 5) {
  try {
    const raw = await fs.readFile(path.join(LOGS_DIR, "pipeline.md"), "utf8");
    const chunks = raw.split(/\n*---\n*/).map(s => s.trim()).filter(Boolean);
    return chunks.slice(0, maxEntries).join("\n\n———\n\n");
  } catch { return ""; }
}

export async function lastDraftDir() {
  try {
    const entries = await fs.readdir(DRAFTS_DIR, { withFileTypes: true });
    let latest = null, latestMtime = 0;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith("_")) continue;
      const full = path.join(DRAFTS_DIR, e.name);
      const st = await fs.stat(full);
      if (st.mtimeMs > latestMtime) { latestMtime = st.mtimeMs; latest = full; }
    }
    return latest;
  } catch { return null; }
}

export async function lastSynthesisDir() {
  const base = path.join(DRAFTS_DIR, "_synthesis");
  try {
    const entries = await fs.readdir(base, { withFileTypes: true });
    let latest = null, latestMtime = 0;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(base, e.name);
      const st = await fs.stat(full);
      if (st.mtimeMs > latestMtime) { latestMtime = st.mtimeMs; latest = full; }
    }
    return latest;
  } catch { return null; }
}

// ── Catch-up / schedule markers ───────────────────────────────────────────
const SCHEDULE_HOUR = 8; // 08:00 server local time — fast pipeline
function utcNow() { return new Date(); }
function todayStr() { return utcNow().toISOString().slice(0, 10); }
const runMarkerPath = () => path.join(LOGS_DIR, ".last-fast-run");
const slowRunMarkerPath = () => path.join(LOGS_DIR, ".last-slow-run");

export async function markRanToday() {
  try { await fs.mkdir(LOGS_DIR, { recursive: true }); await fs.writeFile(runMarkerPath(), todayStr()); }
  catch (e) { console.error(`Failed to write fast run marker: ${e.message}`); }
}

export async function markSlowRanToday() {
  try { await fs.mkdir(LOGS_DIR, { recursive: true }); await fs.writeFile(slowRunMarkerPath(), todayStr()); }
  catch (e) { console.error(`Failed to write slow run marker: ${e.message}`); }
}

export async function shouldRunSlow() {
  const now = utcNow();
  if (!SLOW_SCHEDULE_DAYS.has(now.getUTCDay())) return false;
  if (now.getUTCHours() < SLOW_SCHEDULE_HOUR) return false;
  try { const last = (await fs.readFile(slowRunMarkerPath(), "utf8")).trim(); if (last === todayStr()) return false; }
  catch { /* no marker yet */ }
  return true;
}

export async function shouldCatchUp() {
  try { const last = (await fs.readFile(runMarkerPath(), "utf8")).trim(); if (last === todayStr()) return false; }
  catch { /* no marker yet */ }
  return utcNow().getUTCHours() >= SCHEDULE_HOUR;
}

// ── dev.to: create an unpublished draft via the API ───────────────────────
function parseDevtoTags(tips) {
  if (!tips) return [];
  const m = tips.match(/tags?:\s*([^\n]+)/i);
  if (!m) return [];
  const seg = m[1].split(/\b(?:seo|keywords?|hashtags?)\b/i)[0];
  const seen = new Set();
  const tags = [];
  for (const raw of seg.split(/[,;]/)) {
    const t = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (t && t.length <= 30 && !seen.has(t)) { seen.add(t); tags.push(t); }
    if (tags.length >= 4) break;
  }
  return tags;
}

async function pushDevtoDraft(article, tips) {
  const titleMatch = article.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : "Untitled draft";
  let body = titleMatch ? article.replace(titleMatch[0], "").trimStart() : article;
  body = body.replace(/!\[[^\]]*\]\(images\/([^)]+)\)/g, "**[ 🖼 image: $1 — add in editor ]**");
  const res = await fetch("https://dev.to/api/articles", {
    method: "POST",
    headers: { "api-key": DEVTO_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ article: { title, body_markdown: body, published: false, tags: parseDevtoTags(tips) } }),
  });
  if (!res.ok) throw new Error(`dev.to ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return json.url || (json.id ? `https://dev.to/dashboard` : null);
}

// Strip em/en dashes everywhere (em -> comma, en -> hyphen) so drafts never
// contain long dashes regardless of what the model produces.
function stripFancyDashes(obj) {
  if (typeof obj === "string") return obj.replace(/\s*—\s*/g, ", ").replace(/\s*–\s*/g, "-");
  if (Array.isArray(obj)) return obj.map(stripFancyDashes);
  if (obj && typeof obj === "object") { for (const k of Object.keys(obj)) obj[k] = stripFancyDashes(obj[k]); return obj; }
  return obj;
}

// ── short-video-maker: submit + await render jobs ─────────────────────────
const SVM_BASE = process.env.SVM_URL || "http://short-video-maker:3123";

// reelIndex selects which reel from reels.json (0-based). Falls back to legacy video.json.
export async function submitVideoRender(outDir, reelIndex = 0) {
  let body;
  try {
    const raw = await fs.readFile(path.join(outDir, "reels.json"), "utf8");
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.length) throw new Error("empty");
    if (reelIndex >= arr.length) return { error: `Reel ${reelIndex + 1} not found — this draft has ${arr.length} reel(s).` };
    body = JSON.stringify(arr[reelIndex]);
  } catch {
    try { body = await fs.readFile(path.join(outDir, "video.json"), "utf8"); }
    catch { return { error: "No reels.json or video.json in last draft — run an idea first." }; }
  }
  let res;
  try {
    res = await fetch(`${SVM_BASE}/api/short-video`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
  } catch { return { error: "short-video-maker is not running (start the container first)." }; }
  if (!res.ok) return { error: `short-video-maker error ${res.status}` };
  const job = await res.json();
  return { jobId: job.videoId };
}

// Polls until ready, downloads to outDir/reel-N.mp4. onProgress(elapsedMin) fires every ~5 min.
export async function awaitVideoRender(jobId, outDir, onProgress, reelIndex = 0) {
  for (let i = 0; i < 200; i++) {
    await new Promise(r => setTimeout(r, 30_000));
    let s;
    try { const r = await fetch(`${SVM_BASE}/api/short-video/${jobId}/status`); s = await r.json(); }
    catch { continue; }
    if (onProgress && i > 0 && i % 10 === 0) onProgress(Math.round((i + 1) * 0.5));
    if (s.status === "ready") {
      const dl = await fetch(`${SVM_BASE}/api/short-video/${jobId}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      const outPath = path.join(outDir, `reel-${reelIndex + 1}.mp4`);
      await fs.writeFile(outPath, buf);
      return { ok: true, path: outPath, size: buf.length };
    }
    if (s.status === "failed") return { ok: false, error: s.error || "render failed" };
  }
  return { ok: false, error: "timed out after ~100 min" };
}

// ── B-roll: landscape video clips from freeform descriptions ─────────────

export async function buildBrollConfig(description) {
  const prompt = `Convert this B-roll video description into a short-video-maker JSON config.

Description: "${description}"

Return ONLY a JSON object:
{
  "config": {
    "music": "chill",
    "captionPosition": "bottom",
    "voice": "bm_george",
    "orientation": "landscape"
  },
  "scenes": [
    { "text": "<2-4 word visual label>", "searchTerms": ["<pexels keyword 1>", "<pexels keyword 2>"] }
  ]
}

Rules:
- One scene per distinct visual (split on commas, "and", semicolons)
- text: 2-4 word label describing what is shown on screen
- searchTerms: 2 plain English nouns for Pexels stock footage search
- music must be exactly one of: sad, melancholic, happy, excited, chill, uneasy, angry, dark, hopeful, contemplative, funny/quirky, euphoric/high
- orientation: always "landscape"
- 3-6 scenes total`;
  return callClaude(prompt, BROLL_MODEL);
}

export async function submitDirectConfig(config) {
  let res;
  try {
    res = await fetch(`${SVM_BASE}/api/short-video`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(config),
    });
  } catch { return { error: "short-video-maker is not running (start the container first)." }; }
  if (!res.ok) return { error: `short-video-maker error ${res.status}` };
  const job = await res.json();
  return { jobId: job.videoId };
}

export async function awaitAndSaveRender(jobId, outputPath, onProgress) {
  for (let i = 0; i < 200; i++) {
    await new Promise(r => setTimeout(r, 30_000));
    let s;
    try { const r = await fetch(`${SVM_BASE}/api/short-video/${jobId}/status`); s = await r.json(); }
    catch { continue; }
    if (onProgress && i > 0 && i % 10 === 0) onProgress(Math.round((i + 1) * 0.5));
    if (s.status === "ready") {
      const dl = await fetch(`${SVM_BASE}/api/short-video/${jobId}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, buf);
      return { ok: true, path: outputPath, size: buf.length };
    }
    if (s.status === "failed") return { ok: false, error: s.error || "render failed" };
  }
  return { ok: false, error: "timed out after ~100 min" };
}

export async function getBrollOutputPath(label) {
  const dir = path.join(DRAFTS_DIR, "_broll");
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, `${label}-${Date.now()}.mp4`);
}

function parseBrollCues(script) {
  const regex = /\[B-?[Rr]oll[:\s]+([^\]]+)\]/g;
  const seen = new Set();
  const cues = [];
  let m;
  while ((m = regex.exec(script)) !== null) {
    const cue = m[1].trim();
    if (!seen.has(cue)) { seen.add(cue); cues.push(cue); }
  }
  return cues;
}

// ── Fast pipeline: per-idea → LinkedIn + X posts + Reels ─────────────────
async function processFastIdeas() {
  const results = [];
  let files = [];
  try {
    files = (await fs.readdir(IDEAS_DIR)).filter(f => f.endsWith(".md"));
  } catch {
    return { error: `Ideas dir not found: ${IDEAS_DIR}` };
  }

  const analytics = await loadAnalytics();
  if (analytics) console.log("Analytics loaded from", ANALYTICS_DIR);

  for (const file of files) {
    const full = path.join(IDEAS_DIR, file);
    const raw = await fs.readFile(full, "utf8");
    const note = matter(raw);
    if ((note.data.status || "").toLowerCase() !== "idea") continue;

    try {
      const slug = file.replace(/\.md$/, "").replace(/\.+$/, ""); // strip trailing periods — invalid in Windows paths
      const draft = stripFancyDashes(
        await claudeFastDraft(`Idea note "${file}":\n${note.content}`, analytics)
      );
      const outDir = path.join(DRAFTS_DIR, slug);
      await fs.mkdir(outDir, { recursive: true });

      const withTips = (content, tips) => tips ? `${content}${TIPS_DELIMITER}${tips}` : content;

      if (draft.linkedin)
        await fs.writeFile(path.join(outDir, "linkedin.md"), withTips(draft.linkedin, draft.linkedin_tips));

      if (draft.x_posts?.length) {
        const posts = draft.x_posts.join(X_POST_DELIMITER);
        await fs.writeFile(path.join(outDir, "x-posts.md"),
          draft.x_tips ? `${posts}${TIPS_DELIMITER}${draft.x_tips}` : posts);
      }

      if (draft.reels?.length) {
        await fs.writeFile(path.join(outDir, "reels.json"), JSON.stringify(draft.reels, null, 2));
        const sections = draft.reels.map((reel, ri) => {
          const scenes = (reel.scenes || []).map((s, si) =>
            `### Scene ${si + 1}\n**Narration:** ${s.text}\n**Search terms:** ${(s.searchTerms || []).join(", ")}`
          ).join("\n\n");
          return `## Reel ${ri + 1} — ${reel.config?.music || ""}\n\n${scenes}`;
        }).join("\n\n---\n\n");
        const tip = draft.reels_tips ? `\n\n---\n\n**Caption tips:** ${draft.reels_tips}` : "";
        await fs.writeFile(path.join(outDir, "reels-script.md"), `# Reel scripts\n\n${sections}${tip}`);
      }

      if (draft._notes)
        await fs.writeFile(path.join(outDir, "_notes.md"), draft._notes);

      let localImages = {};
      if (draft.image_prompts && Object.keys(draft.image_prompts).length) {
        console.log(`Generating images for ${slug}…`);
        localImages = await generateAllImages(draft.image_prompts, outDir);
      }

      note.data.status = "fast-drafted";
      note.data.drafted_on = new Date().toISOString().slice(0, 10);
      await fs.writeFile(full, matter.stringify(note.content, note.data));

      const imagesGenerated = Object.values(localImages).reduce(
        (sum, p) => sum + (Array.isArray(p) ? p.filter(Boolean).length : (p ? 1 : 0)), 0);
      results.push({ file, channels: ["linkedin", "x", "reels"], drafts_written: outDir, images_generated: imagesGenerated });
    } catch (e) {
      results.push({ file, error: String(e.message || e) });
    }
  }
  await writeRunLog(results);
  return { source: "fast", processed: results };
}

// ── Slow pipeline: synthesize the week's fast-drafted ideas ──────────────
async function processSynthesis() {
  const cutoff = new Date(Date.now() - SLOW_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);

  let files = [];
  try {
    files = (await fs.readdir(IDEAS_DIR)).filter(f => f.endsWith(".md"));
  } catch {
    return { error: `Ideas dir not found: ${IDEAS_DIR}` };
  }

  const ready = [];
  for (const file of files) {
    const note = matter(await fs.readFile(path.join(IDEAS_DIR, file), "utf8"));
    if ((note.data.status || "").toLowerCase() !== "fast-drafted") continue;
    if (note.data.drafted_on && note.data.drafted_on < cutoff) continue;
    ready.push({ file, note, slug: file.replace(/\.md$/, "") });
  }

  if (ready.length < 2) {
    console.log(`Synthesis skipped — only ${ready.length} fast-drafted idea(s) in past ${SLOW_LOOKBACK_DAYS} days (need ≥2)`);
    return { source: "slow", processed: [], skippedReason: "too few ideas" };
  }

  const parts = [];
  for (const { slug, note } of ready) {
    const outDir = path.join(DRAFTS_DIR, slug);
    let li = "", x = "";
    try { li = (await fs.readFile(path.join(outDir, "linkedin.md"), "utf8")).split(TIPS_DELIMITER)[0].trim(); } catch {}
    try {
      const raw = await fs.readFile(path.join(outDir, "x-posts.md"), "utf8");
      x = raw.split(TIPS_DELIMITER)[0].split(X_POST_DELIMITER).slice(0, 3).join("\n\n").trim();
    } catch {}
    parts.push(`## "${slug}"\n${note.content.trim()}\n\nLinkedIn:\n${li}\n\nX posts:\n${x}`);
  }

  const analytics = await loadAnalytics();

  try {
    const draft = stripFancyDashes(await claudeSlowDraft(parts.join("\n\n---\n\n"), analytics));
    const dateStr = todayStr();
    const outDir = path.join(DRAFTS_DIR, "_synthesis", dateStr);
    await fs.mkdir(outDir, { recursive: true });

    const withTips = (content, tips) => tips ? `${content}${TIPS_DELIMITER}${tips}` : content;

    if (draft.devto) {
      await fs.writeFile(path.join(outDir, "devto.md"), withTips(draft.devto, draft.devto_tips));
      if (DEVTO_API_KEY) {
        try {
          const url = await pushDevtoDraft(draft.devto, draft.devto_tips);
          if (url) await fs.writeFile(path.join(outDir, "devto-draft-url.txt"), url);
          console.log("dev.to draft created:", url);
        } catch (e) { console.error("dev.to push failed:", e.message); }
      }
    }
    if (draft.youtube) {
      await fs.writeFile(path.join(outDir, "youtube-script.md"), withTips(draft.youtube, draft.youtube_tips));
      const brollCues = parseBrollCues(draft.youtube);
      if (brollCues.length) {
        await fs.writeFile(path.join(outDir, "broll-cues.json"), JSON.stringify(brollCues, null, 2));
        console.log(`Extracted ${brollCues.length} B-roll cue(s) from YouTube script`);
      }
    }
    if (draft.reddit) {
      const body = typeof draft.reddit === "object"
        ? `# ${draft.reddit.title}\n\n${draft.reddit.body}` : draft.reddit;
      await fs.writeFile(path.join(outDir, "reddit.md"), withTips(body, draft.reddit_tips));
    }
    if (draft._notes)
      await fs.writeFile(path.join(outDir, "_notes.md"), draft._notes);

    let localImages = {};
    if (draft.image_prompts && Object.keys(draft.image_prompts).length) {
      console.log(`Generating synthesis images for ${dateStr}…`);
      localImages = await generateAllImages(draft.image_prompts, outDir);
    }

    for (const { file, note } of ready) {
      note.data.status = "fully-drafted";
      await fs.writeFile(path.join(IDEAS_DIR, file), matter.stringify(note.content, note.data));
    }

    const imagesGenerated = Object.values(localImages).reduce(
      (sum, p) => sum + (Array.isArray(p) ? p.filter(Boolean).length : (p ? 1 : 0)), 0);
    const result = { file: `_synthesis/${dateStr}`, channels: ["devto", "youtube", "reddit"], drafts_written: outDir, images_generated: imagesGenerated, ideas_synthesized: ready.map(i => i.slug) };
    await writeRunLog([result]);
    return { source: "slow", processed: [result] };
  } catch (e) {
    const result = { file: `_synthesis/${todayStr()}`, error: String(e.message || e) };
    await writeRunLog([result]);
    return { source: "slow", processed: [result] };
  }
}
