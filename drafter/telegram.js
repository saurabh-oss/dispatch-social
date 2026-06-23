// telegram.js — Telegram bot interface for Dispatch Social
// Long-polling bot (outbound only — no public URL or port forwarding needed).
// Enabled only when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are both set.

import TelegramBot from "node-telegram-bot-api";
import fs from "node:fs/promises";
import path from "node:path";
import {
  runPipelineLocked, runSlowPipeline, createIdeaFromText,
  TIPS_DELIMITER, X_POST_DELIMITER,
  isPipelineRunning, isSlowPipelineRunning,
  listPendingIdeas, readRunLogHead, lastDraftDir, lastSynthesisDir,
  submitVideoRender, awaitVideoRender,
  buildBrollConfig, submitDirectConfig, awaitAndSaveRender, getBrollOutputPath,
} from "./pipeline.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

let bot = null;
let allowed = null;

export function startTelegramBot() {
  if (!TOKEN || !CHAT_ID) {
    console.log("Telegram bot disabled (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable)");
    return;
  }

  bot = new TelegramBot(TOKEN, { polling: true });
  allowed = String(CHAT_ID);

  bot.on("message", async (msg) => {
    if (String(msg.chat.id) !== allowed) return;
    const text = (msg.text || "").trim();
    try {
      if (text === "/start" || text === "/help") {
        await bot.sendMessage(allowed, helpText());
      } else if (text === "/run") {
        await bot.sendMessage(allowed, "⏳ Processing pending ideas…");
        await runAndReport(bot, allowed);
      } else if (text === "/status") {
        await bot.sendMessage(allowed, isPipelineRunning()
          ? "⚙️ A drafting run is in progress right now."
          : "✅ Idle — send an idea, or /run to process pending ones.");
      } else if (text === "/pending") {
        const p = await listPendingIdeas();
        await bot.sendMessage(allowed, p.length
          ? "📥 Waiting to be drafted:\n" + p.map(t => "• " + t).join("\n")
          : "No pending ideas — nothing is waiting.");
      } else if (text === "/log") {
        const log = await readRunLogHead(5);
        await safeSend(bot, allowed, log ? "🗒 Recent runs:\n\n" + log : "No run history yet.");
      } else if (text === "/run-weekly") {
        if (isSlowPipelineRunning()) { await bot.sendMessage(allowed, "⏳ Weekly synthesis already running."); return; }
        await bot.sendMessage(allowed, "📰 Starting weekly synthesis (dev.to + YouTube + Reddit)…");
        runSlowPipeline().then(async (r) => {
          if (r?.skipped) return;
          await deliverSlowResult(bot, allowed, r, { header: "📰 Weekly synthesis complete" });
        }).catch(e => bot.sendMessage(allowed, `⚠️ Synthesis error: ${e.message}`).catch(() => {}));
      } else if (text.startsWith("/render-broll")) {
        const parts = text.trim().split(/\s+/);
        const cueIndex = parts[1] ? Math.max(0, parseInt(parts[1], 10) - 1) : 0;
        await handleBrollRender(bot, allowed, cueIndex);
      } else if (text.startsWith("/render")) {
        const parts = text.trim().split(/\s+/);
        const reelIndex = parts[1] ? Math.max(0, parseInt(parts[1], 10) - 1) : 0;
        const dir = await lastDraftDir();
        if (!dir) { await bot.sendMessage(allowed, "No drafts yet — run an idea first."); return; }
        const { jobId, error } = await submitVideoRender(dir, reelIndex);
        if (error) { await bot.sendMessage(allowed, `⚠️ ${error}`); return; }
        await bot.sendMessage(allowed, `🎬 Reel ${reelIndex + 1} render started. I'll send the video in about 30 min.`);
        awaitVideoRender(jobId, dir, (min) => {
          bot.sendMessage(allowed, `⏳ Still rendering… (${min} min elapsed)`).catch(() => {});
        }, reelIndex).then(async (result) => {
          if (!result.ok) { await bot.sendMessage(allowed, `❌ Render failed: ${result.error}`); return; }
          const mb = (result.size / 1024 / 1024).toFixed(1);
          if (result.size <= 50 * 1024 * 1024) {
            await bot.sendVideo(allowed, result.path, { caption: `🎬 Reel ${reelIndex + 1} (${mb} MB) — ready to post!` });
          } else {
            await bot.sendMessage(allowed, `✅ Render done (${mb} MB — too large for Telegram).\nVault: Drafts/${path.basename(dir)}/reel-${reelIndex + 1}.mp4`);
          }
        }).catch(e => bot.sendMessage(allowed, `⚠️ Render error: ${e.message}`).catch(() => {}));
      } else if (text === "/last") {
        const dir = await lastDraftDir();
        if (!dir) { await bot.sendMessage(allowed, "No drafts yet."); }
        else { await bot.sendMessage(allowed, "📦 Re-sending latest drafts: " + path.basename(dir)); await sendDraftFiles(bot, allowed, dir); }
      } else if (/^b-?roll[:\s]/i.test(text)) {
        await handleBrollMessage(bot, allowed, text.replace(/^b-?roll[:\s]+/i, "").trim());
      } else if (!text || text.startsWith("/")) {
        await bot.sendMessage(allowed, "Unknown command. Send an idea as a plain message, or /help for commands.");
      } else if (!looksLikeIdea(text)) {
        await bot.sendMessage(allowed, "🤔 That doesn't look like an idea — send a bit more detail (a sentence or two), or use /run to process pending ideas.");
      } else {
        await handleNewIdea(bot, allowed, text);
      }
    } catch (e) {
      await bot.sendMessage(allowed, `⚠️ Error: ${e.message}`).catch(() => {});
    }
  });

  bot.on("polling_error", (e) => console.error("Telegram polling error:", e.message));
  console.log("Telegram bot started (long polling)");
}

function looksLikeIdea(text) {
  return text.length >= 15 && text.split(/\s+/).filter(Boolean).length >= 3;
}

function helpText() {
  return [
    "🤖 Dispatch Social",
    "",
    "Send me an idea as a plain message → I draft all channels and send them back here.",
    "",
    "Commands:",
    "• /run — draft pending ideas (LinkedIn + X posts + reels)",
    "• /run-weekly — synthesise this week's ideas into dev.to + YouTube + Reddit",
    "• /render — render last draft's reel 1 as .mp4 | /render 2 for reel 2",
    "• /render-broll N — render B-roll cue N from last weekly synthesis",
    "• B-roll: <description> — generate a landscape B-roll clip for YouTube",
    "• /pending — list ideas waiting to be drafted",
    "• /status — is a run in progress?",
    "• /log — recent run history",
    "• /last — re-send the most recent drafts",
    "• /help — show this message",
    "",
    "Short posts come back as messages, long-form as files, images as photos.",
  ].join("\n");
}

async function handleNewIdea(bot, chatId, text) {
  const { file } = await createIdeaFromText(text);
  await bot.sendMessage(chatId, `📝 Saved idea: ${file.replace(/\.md$/, "")}\n⏳ Drafting all channels…`);
  await runAndReport(bot, chatId);
}

async function runAndReport(bot, chatId) {
  const result = await runPipelineLocked();
  await deliverResult(bot, chatId, result, { notifyIfEmpty: true });
}

export async function reportRunResult(result, opts = {}) {
  if (!bot || !allowed) return;
  await deliverResult(bot, allowed, result, { notifyIfEmpty: false, ...opts });
}

export async function reportSlowResult(result, opts = {}) {
  if (!bot || !allowed) return;
  await deliverSlowResult(bot, allowed, result, opts);
}

async function deliverResult(bot, chatId, result, { header = "", notifyIfEmpty = true } = {}) {
  if (result?.skipped) {
    if (notifyIfEmpty) await bot.sendMessage(chatId, "⏳ A run is already in progress — your idea is saved. Send /run again once it finishes.");
    return;
  }
  if (result?.error) { await bot.sendMessage(chatId, `⚠️ ${result.error}`); return; }
  const processed = result.processed || [];
  if (!processed.length) {
    if (notifyIfEmpty) await bot.sendMessage(chatId, "No new ideas to process (nothing with status: idea).");
    return;
  }
  if (header) await bot.sendMessage(chatId, header);
  for (const r of processed) {
    if (r.error) { await bot.sendMessage(chatId, `❌ ${r.file}: ${r.error}`); continue; }
    const imgs = r.images_generated ? ` | ${r.images_generated} images` : "";
    await bot.sendMessage(chatId, `✅ ${r.file.replace(/\.md$/, "")} — ${r.channels.join(", ")}${imgs}`);
    await sendDraftFiles(bot, chatId, r.drafts_written);
  }
}

async function deliverSlowResult(bot, chatId, result, { header = "" } = {}) {
  if (result?.skipped) return;
  if (result?.error) { await bot.sendMessage(chatId, `⚠️ Synthesis error: ${result.error}`); return; }
  const processed = result.processed || [];
  if (!processed.length || processed[0]?.skippedReason) {
    await bot.sendMessage(chatId, "📰 Synthesis skipped — need ≥2 fast-drafted ideas in the past 7 days.");
    return;
  }
  if (header) await bot.sendMessage(chatId, header);
  for (const r of processed) {
    if (r.error) { await bot.sendMessage(chatId, `❌ Synthesis: ${r.error}`); continue; }
    const ideaList = r.ideas_synthesized?.length ? `\nIdeas: ${r.ideas_synthesized.join(", ")}` : "";
    await bot.sendMessage(chatId, `✅ ${r.file} — ${r.channels.join(", ")}${ideaList}`);
    await sendSynthesisFiles(bot, chatId, r.drafts_written);
  }
}

async function sendDraftFiles(bot, chatId, outDir) {
  const imgDir = path.join(outDir, "images");
  await sendImage(bot, chatId, path.join(imgDir, "shared-0.png"), "🖼 Hero image — use for LinkedIn and X posts");
  await sendChannel(bot, chatId, outDir, "📌 LinkedIn", "linkedin.md", false);
  await sendXPosts(bot, chatId, outDir);
  const reelsJson = await readIfExists(path.join(outDir, "reels.json"));
  if (reelsJson) {
    const count = JSON.parse(reelsJson).length;
    await safeSend(bot, chatId, `🎞 ${count} reel script(s) ready.\nSend /render for reel 1, /render 2 for reel 2, /render 3 for reel 3.`);
    await sendDoc(bot, chatId, "🎞 reels.json", path.join(outDir, "reels.json"));
    await sendChannel(bot, chatId, outDir, "🎞 Reel scripts (review before rendering)", "reels-script.md", true);
  }
  await sendDoc(bot, chatId, "🗒 Notes", path.join(outDir, "_notes.md"));
}

async function sendSynthesisFiles(bot, chatId, outDir) {
  const imgDir = path.join(outDir, "images");
  await sendImage(bot, chatId, path.join(imgDir, "shared-0.png"), "🖼 dev.to cover image");
  const devtoUrl = await readIfExists(path.join(outDir, "devto-draft-url.txt"));
  if (devtoUrl) {
    await safeSend(bot, chatId, "📄 dev.to draft created — review and publish:\n" + devtoUrl.trim());
  } else {
    await sendChannel(bot, chatId, outDir, "📄 dev.to article", "devto.md", true);
  }
  await sendImage(bot, chatId, path.join(imgDir, "devto_inline-0.png"), "🖼 dev.to inline image 1");
  await sendImage(bot, chatId, path.join(imgDir, "devto_inline-1.png"), "🖼 dev.to inline image 2");
  await sendChannel(bot, chatId, outDir, "🎬 YouTube script", "youtube-script.md", true);
  const brollRaw = await readIfExists(path.join(outDir, "broll-cues.json"));
  if (brollRaw) {
    const cues = JSON.parse(brollRaw);
    const list = cues.map((c, i) => `${i + 1}. ${c}`).join("\n");
    await safeSend(bot, chatId, `🎥 ${cues.length} B-roll cue(s) extracted:\n${list}\n\nSend /render-broll 1 to render cue 1, etc.`);
  }
  await sendChannel(bot, chatId, outDir, "👽 Reddit", "reddit.md", false);
  await sendDoc(bot, chatId, "🗒 Notes", path.join(outDir, "_notes.md"));
}

async function sendXPosts(bot, chatId, outDir) {
  const raw = await readIfExists(path.join(outDir, "x-posts.md"));
  if (!raw) return sendChannel(bot, chatId, outDir, "📣 X post", "x.md", false);
  const [postsSection, tips] = raw.includes(TIPS_DELIMITER)
    ? [raw.split(TIPS_DELIMITER)[0], raw.split(TIPS_DELIMITER)[1]]
    : [raw, ""];
  const posts = postsSection.split(X_POST_DELIMITER).map(p => p.trim()).filter(Boolean);
  for (let i = 0; i < posts.length; i++)
    await safeSend(bot, chatId, `📣 X post ${i + 1}/${posts.length}\n\n${posts[i]}`);
  if (tips?.trim()) await safeSend(bot, chatId, `ℹ️ X tips:\n${tips.trim()}`);
}

async function handleBrollMessage(bot, chatId, description) {
  if (!description) { await bot.sendMessage(chatId, "Usage: B-roll: <scene description>"); return; }
  await bot.sendMessage(chatId, `🎥 Building B-roll for: "${description.slice(0, 80)}"\nRendering in about 30 min…`);
  let config;
  try { config = await buildBrollConfig(description); }
  catch (e) { await bot.sendMessage(chatId, `⚠️ Config error: ${e.message}`); return; }
  const { jobId, error } = await submitDirectConfig(config);
  if (error) { await bot.sendMessage(chatId, `⚠️ ${error}`); return; }
  const outPath = await getBrollOutputPath("manual");
  awaitAndSaveRender(jobId, outPath, (min) => {
    bot.sendMessage(chatId, `⏳ B-roll still rendering… (${min} min elapsed)`).catch(() => {});
  }).then(async (result) => {
    if (!result.ok) { await bot.sendMessage(chatId, `❌ B-roll render failed: ${result.error}`); return; }
    const mb = (result.size / 1024 / 1024).toFixed(1);
    if (result.size <= 50 * 1024 * 1024) {
      await bot.sendVideo(chatId, result.path, { caption: `🎥 B-roll (${mb} MB)` });
    } else {
      await bot.sendMessage(chatId, `✅ B-roll done (${mb} MB — too large for Telegram).\nVault: Drafts/_broll/${path.basename(result.path)}`);
    }
  }).catch(e => bot.sendMessage(chatId, `⚠️ B-roll error: ${e.message}`).catch(() => {}));
}

async function handleBrollRender(bot, chatId, cueIndex) {
  const dir = await lastSynthesisDir();
  if (!dir) { await bot.sendMessage(chatId, "No synthesis run yet — use /run-weekly first."); return; }
  let cues;
  try { cues = JSON.parse(await fs.readFile(path.join(dir, "broll-cues.json"), "utf8")); }
  catch { await bot.sendMessage(chatId, "No B-roll cues in last synthesis — run /run-weekly first."); return; }
  if (cueIndex >= cues.length) {
    await bot.sendMessage(chatId, `Only ${cues.length} B-roll cue(s) available (1–${cues.length}).`); return;
  }
  const description = cues[cueIndex];
  await bot.sendMessage(chatId, `🎥 Building B-roll ${cueIndex + 1}: "${description.slice(0, 80)}"\nRendering in about 30 min…`);
  let config;
  try { config = await buildBrollConfig(description); }
  catch (e) { await bot.sendMessage(chatId, `⚠️ Config error: ${e.message}`); return; }
  const { jobId, error } = await submitDirectConfig(config);
  if (error) { await bot.sendMessage(chatId, `⚠️ ${error}`); return; }
  const outPath = path.join(dir, `broll-${cueIndex + 1}.mp4`);
  awaitAndSaveRender(jobId, outPath, (min) => {
    bot.sendMessage(chatId, `⏳ B-roll ${cueIndex + 1} still rendering… (${min} min elapsed)`).catch(() => {});
  }).then(async (result) => {
    if (!result.ok) { await bot.sendMessage(chatId, `❌ B-roll ${cueIndex + 1} render failed: ${result.error}`); return; }
    const mb = (result.size / 1024 / 1024).toFixed(1);
    if (result.size <= 50 * 1024 * 1024) {
      await bot.sendVideo(chatId, result.path, { caption: `🎥 B-roll ${cueIndex + 1} (${mb} MB)` });
    } else {
      await bot.sendMessage(chatId, `✅ B-roll ${cueIndex + 1} done (${mb} MB — too large).\nVault: Drafts/_synthesis/${path.basename(dir)}/broll-${cueIndex + 1}.mp4`);
    }
  }).catch(e => bot.sendMessage(chatId, `⚠️ B-roll error: ${e.message}`).catch(() => {}));
}

async function readIfExists(p) {
  try { return await fs.readFile(p, "utf8"); } catch { return null; }
}

function splitTips(raw) {
  const idx = raw.indexOf(TIPS_DELIMITER);
  if (idx === -1) return [raw.trim(), ""];
  return [raw.slice(0, idx).trim(), raw.slice(idx + TIPS_DELIMITER.length).trim()];
}

async function sendChannel(bot, chatId, outDir, label, filename, asDoc) {
  const raw = await readIfExists(path.join(outDir, filename));
  if (raw == null) return;
  const [post, tips] = splitTips(raw);
  try {
    if (asDoc) {
      await bot.sendDocument(chatId, Buffer.from(post), { caption: label }, { filename, contentType: "text/markdown" });
    } else {
      await safeSend(bot, chatId, `${label}\n\n${post}`);
    }
  } catch (e) { console.error(`Telegram send [${label}] failed: ${e.message}`); }
  if (tips) await safeSend(bot, chatId, `ℹ️ ${label} tips:\n${tips}`);
}

async function safeSend(bot, chatId, text) {
  try {
    if (text.length <= 4000) {
      await bot.sendMessage(chatId, text);
    } else {
      await bot.sendDocument(chatId, Buffer.from(text), {}, { filename: "content.md", contentType: "text/markdown" });
    }
  } catch (e) { console.error(`Telegram send failed: ${e.message}`); }
}

async function sendDoc(bot, chatId, label, filePath) {
  if ((await readIfExists(filePath)) == null) return;
  try { await bot.sendDocument(chatId, filePath, { caption: label }); }
  catch (e) { console.error(`Telegram doc [${label}] failed: ${e.message}`); }
}

async function sendImage(bot, chatId, imgPath, caption) {
  try { await fs.access(imgPath); } catch { return; }
  try { await bot.sendPhoto(chatId, imgPath, caption ? { caption } : {}); }
  catch (e) { console.error(`Telegram photo [${path.basename(imgPath)}] failed: ${e.message}`); }
}
