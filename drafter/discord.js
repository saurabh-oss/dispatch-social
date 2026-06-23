// discord.js — Discord bot interface for Dispatch Social
// Enabled only when DISCORD_BOT_TOKEN + DISCORD_ALLOWED_USER are set.

import { Client, GatewayIntentBits, Partials, ChannelType } from "discord.js";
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

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const ALLOWED = process.env.DISCORD_ALLOWED_USER;
const MAX = 1900;

let dmChannel = null;

export function startDiscordBot() {
  if (!TOKEN || !ALLOWED) {
    console.log("Discord bot disabled (set DISCORD_BOT_TOKEN + DISCORD_ALLOWED_USER to enable)");
    return;
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });

  client.once("ready", async () => {
    console.log(`Discord bot started as ${client.user.tag}`);
    try {
      const user = await client.users.fetch(ALLOWED);
      dmChannel = await user.createDM();
    } catch (e) { console.error("Discord: could not open DM channel:", e.message); }
  });

  client.on("messageCreate", async (msg) => {
    try {
      if (msg.author.bot) return;
      if (String(msg.author.id) !== String(ALLOWED)) return;
      const isDM = msg.channel.type === ChannelType.DM;
      if (!isDM && !msg.mentions.has(client.user)) return;
      const text = msg.content.replace(/<@!?\d+>/g, "").trim();
      const ch = msg.channel;

      if (text === "/start" || text === "/help" || text === "") {
        await send(ch, helpText());
      } else if (text === "/run") {
        await send(ch, "⏳ Processing pending ideas…");
        await runAndReport(ch);
      } else if (text === "/status") {
        await send(ch, isPipelineRunning() ? "⚙️ A run is in progress right now." : "✅ Idle, send an idea or /run.");
      } else if (text === "/pending") {
        const p = await listPendingIdeas();
        await send(ch, p.length ? "📥 Waiting to be drafted:\n" + p.map(t => "• " + t).join("\n") : "No pending ideas.");
      } else if (text === "/log") {
        const log = await readRunLogHead(5);
        await send(ch, log ? "🗒 Recent runs:\n\n" + log : "No run history yet.");
      } else if (text === "/run-weekly") {
        if (isSlowPipelineRunning()) { await send(ch, "⏳ Weekly synthesis already running."); return; }
        await send(ch, "📰 Starting weekly synthesis (dev.to + YouTube + Reddit)…");
        runSlowPipeline().then(async (r) => {
          if (r?.skipped) return;
          await deliverSlowResult(ch, r, { header: "📰 Weekly synthesis complete" });
        }).catch(e => send(ch, `⚠️ Synthesis error: ${e.message}`).catch(() => {}));
      } else if (text.startsWith("/render-broll")) {
        const parts = text.trim().split(/\s+/);
        const cueIndex = parts[1] ? Math.max(0, parseInt(parts[1], 10) - 1) : 0;
        await handleBrollRender(ch, cueIndex);
      } else if (text.startsWith("/render")) {
        const parts = text.trim().split(/\s+/);
        const reelIndex = parts[1] ? Math.max(0, parseInt(parts[1], 10) - 1) : 0;
        const dir = await lastDraftDir();
        if (!dir) { await send(ch, "No drafts yet — run an idea first."); return; }
        const { jobId, error } = await submitVideoRender(dir, reelIndex);
        if (error) { await send(ch, `⚠️ ${error}`); return; }
        await send(ch, `🎬 Reel ${reelIndex + 1} render started. I'll send the video in about 30 min.`);
        awaitVideoRender(jobId, dir, (min) => {
          send(ch, `⏳ Still rendering… (${min} min elapsed)`).catch(() => {});
        }, reelIndex).then(async (result) => {
          if (!result.ok) { await send(ch, `❌ Render failed: ${result.error}`); return; }
          const mb = (result.size / 1024 / 1024).toFixed(1);
          const filename = `reel-${reelIndex + 1}.mp4`;
          if (result.size <= 8 * 1024 * 1024) {
            const buf = await fs.readFile(result.path);
            await ch.send({ content: `🎬 ${filename} (${mb} MB) — ready to post!`, files: [{ attachment: buf, name: filename }] });
          } else {
            await send(ch, `✅ Render done (${mb} MB).\nVault: Drafts/${path.basename(dir)}/${filename}`);
          }
        }).catch(e => send(ch, `⚠️ Render error: ${e.message}`).catch(() => {}));
      } else if (text === "/last") {
        const dir = await lastDraftDir();
        if (!dir) await send(ch, "No drafts yet.");
        else { await send(ch, "📦 Re-sending latest drafts: " + path.basename(dir)); await sendDraftFiles(ch, dir); }
      } else if (/^b-?roll[:\s]/i.test(text)) {
        await handleBrollMessage(ch, text.replace(/^b-?roll[:\s]+/i, "").trim());
      } else if (text.startsWith("/")) {
        await send(ch, "Unknown command. Send an idea as a plain message, or /help.");
      } else if (!looksLikeIdea(text)) {
        await send(ch, "🤔 That doesn't look like an idea, send a bit more detail, or /run.");
      } else {
        await handleNewIdea(ch, text);
      }
    } catch (e) {
      try { await send(msg.channel, `⚠️ Error: ${e.message}`); } catch {}
    }
  });

  client.on("error", (e) => console.error("Discord error:", e.message));
  client.login(TOKEN).catch((e) => console.error("Discord login failed:", e.message));
}

function helpText() {
  return [
    "🤖 Dispatch Social",
    "",
    "Send me an idea as a plain message and I draft all channels and send them back here.",
    "",
    "Commands:",
    "• /run — draft pending ideas (LinkedIn + X posts + reels)",
    "• /run-weekly — synthesise this week's ideas into dev.to + YouTube + Reddit",
    "• /render — render last draft's reel 1 | /render 2 for reel 2",
    "• /render-broll N — render B-roll cue N from last weekly synthesis",
    "• B-roll: <description> — generate a landscape B-roll clip for YouTube",
    "• /pending — list ideas waiting to be drafted",
    "• /status — is a run in progress?",
    "• /log — recent run history",
    "• /last — re-send the most recent drafts",
    "• /help — this message",
  ].join("\n");
}

function looksLikeIdea(text) {
  return text.length >= 15 && text.split(/\s+/).filter(Boolean).length >= 3;
}

async function handleNewIdea(ch, text) {
  const { file } = await createIdeaFromText(text);
  await send(ch, `📝 Saved idea: ${file.replace(/\.md$/, "")}\n⏳ Drafting all channels…`);
  await runAndReport(ch);
}

async function runAndReport(ch) {
  const result = await runPipelineLocked();
  if (result?.skipped) { await send(ch, "⏳ A run is already in progress — try again once it finishes."); return; }
  if (result?.error) { await send(ch, `⚠️ ${result.error}`); return; }
  const processed = result.processed || [];
  if (!processed.length) { await send(ch, "No new ideas to process (nothing with status: idea)."); return; }
  for (const r of processed) {
    if (r.error) { await send(ch, `❌ ${r.file}: ${r.error}`); continue; }
    const imgs = r.images_generated ? ` | ${r.images_generated} images` : "";
    await send(ch, `✅ ${r.file.replace(/\.md$/, "")} — ${r.channels.join(", ")}${imgs}`);
    await sendDraftFiles(ch, r.drafts_written);
  }
}

async function sendDraftFiles(ch, outDir) {
  const imgDir = path.join(outDir, "images");
  await sendImage(ch, path.join(imgDir, "shared-0.png"), "🖼 Hero image — use for LinkedIn and X posts");
  await sendChannel(ch, outDir, "📌 LinkedIn", "linkedin.md", false);
  await sendXPosts(ch, outDir);
  const reelsJson = await readIfExists(path.join(outDir, "reels.json"));
  if (reelsJson) {
    const count = JSON.parse(reelsJson).length;
    await send(ch, `🎞 ${count} reel script(s) ready.\nSend /render for reel 1, /render 2 for reel 2, /render 3 for reel 3.`);
    await ch.send({ content: "🎞 reels.json", files: [{ attachment: Buffer.from(reelsJson, "utf8"), name: "reels.json" }] });
    await sendDoc(ch, "🎞 Reel scripts (review before rendering)", path.join(outDir, "reels-script.md"));
  }
  await sendDoc(ch, "🗒 Notes", path.join(outDir, "_notes.md"));
}

async function sendSynthesisFiles(ch, outDir) {
  const imgDir = path.join(outDir, "images");
  await sendImage(ch, path.join(imgDir, "shared-0.png"), "🖼 dev.to cover image");
  const devtoUrl = await readIfExists(path.join(outDir, "devto-draft-url.txt"));
  if (devtoUrl) {
    await send(ch, "📄 dev.to draft created — review and publish:\n" + devtoUrl.trim());
  } else {
    await sendChannel(ch, outDir, "📄 dev.to article", "devto.md", true);
  }
  await sendImage(ch, path.join(imgDir, "devto_inline-0.png"), "🖼 dev.to inline image 1");
  await sendImage(ch, path.join(imgDir, "devto_inline-1.png"), "🖼 dev.to inline image 2");
  await sendDoc(ch, "🎬 YouTube script", path.join(outDir, "youtube-script.md"));
  const brollRaw = await readIfExists(path.join(outDir, "broll-cues.json"));
  if (brollRaw) {
    const cues = JSON.parse(brollRaw);
    const list = cues.map((c, i) => `${i + 1}. ${c}`).join("\n");
    await send(ch, `🎥 ${cues.length} B-roll cue(s) extracted:\n${list}\n\nSend /render-broll 1 to render cue 1, etc.`);
  }
  await sendChannel(ch, outDir, "👽 Reddit", "reddit.md", false);
  await sendDoc(ch, "🗒 Notes", path.join(outDir, "_notes.md"));
}

async function sendXPosts(ch, outDir) {
  const raw = await readIfExists(path.join(outDir, "x-posts.md"));
  if (!raw) return sendChannel(ch, outDir, "📣 X post", "x.md", false);
  const [postsSection, tips] = raw.includes(TIPS_DELIMITER)
    ? [raw.split(TIPS_DELIMITER)[0], raw.split(TIPS_DELIMITER)[1]]
    : [raw, ""];
  const posts = postsSection.split(X_POST_DELIMITER).map(p => p.trim()).filter(Boolean);
  for (let i = 0; i < posts.length; i++)
    await send(ch, `📣 X post ${i + 1}/${posts.length}\n\n${posts[i]}`);
  if (tips?.trim()) await send(ch, `ℹ️ X tips:\n${tips.trim()}`);
}

async function handleBrollMessage(ch, description) {
  if (!description) { await send(ch, "Usage: B-roll: <scene description>"); return; }
  await send(ch, `🎥 Building B-roll for: "${description.slice(0, 80)}"\nRendering in about 30 min…`);
  let config;
  try { config = await buildBrollConfig(description); }
  catch (e) { await send(ch, `⚠️ Config error: ${e.message}`); return; }
  const { jobId, error } = await submitDirectConfig(config);
  if (error) { await send(ch, `⚠️ ${error}`); return; }
  const outPath = await getBrollOutputPath("manual");
  awaitAndSaveRender(jobId, outPath, (min) => {
    send(ch, `⏳ B-roll still rendering… (${min} min elapsed)`).catch(() => {});
  }).then(async (result) => {
    if (!result.ok) { await send(ch, `❌ B-roll render failed: ${result.error}`); return; }
    const mb = (result.size / 1024 / 1024).toFixed(1);
    if (result.size <= 8 * 1024 * 1024) {
      const buf = await fs.readFile(result.path);
      await ch.send({ content: `🎥 B-roll (${mb} MB)`, files: [{ attachment: buf, name: path.basename(result.path) }] });
    } else {
      await send(ch, `✅ B-roll done (${mb} MB — too large for Discord).\nVault: Drafts/_broll/${path.basename(result.path)}`);
    }
  }).catch(e => send(ch, `⚠️ B-roll error: ${e.message}`).catch(() => {}));
}

async function handleBrollRender(ch, cueIndex) {
  const dir = await lastSynthesisDir();
  if (!dir) { await send(ch, "No synthesis run yet — use /run-weekly first."); return; }
  let cues;
  try { cues = JSON.parse(await fs.readFile(path.join(dir, "broll-cues.json"), "utf8")); }
  catch { await send(ch, "No B-roll cues in last synthesis — run /run-weekly first."); return; }
  if (cueIndex >= cues.length) { await send(ch, `Only ${cues.length} B-roll cue(s) available (1–${cues.length}).`); return; }
  const description = cues[cueIndex];
  await send(ch, `🎥 Building B-roll ${cueIndex + 1}: "${description.slice(0, 80)}"\nRendering in about 30 min…`);
  let config;
  try { config = await buildBrollConfig(description); }
  catch (e) { await send(ch, `⚠️ Config error: ${e.message}`); return; }
  const { jobId, error } = await submitDirectConfig(config);
  if (error) { await send(ch, `⚠️ ${error}`); return; }
  const outPath = path.join(dir, `broll-${cueIndex + 1}.mp4`);
  awaitAndSaveRender(jobId, outPath, (min) => {
    send(ch, `⏳ B-roll ${cueIndex + 1} still rendering… (${min} min elapsed)`).catch(() => {});
  }).then(async (result) => {
    if (!result.ok) { await send(ch, `❌ B-roll ${cueIndex + 1} render failed: ${result.error}`); return; }
    const mb = (result.size / 1024 / 1024).toFixed(1);
    if (result.size <= 8 * 1024 * 1024) {
      const buf = await fs.readFile(result.path);
      await ch.send({ content: `🎥 B-roll ${cueIndex + 1} (${mb} MB)`, files: [{ attachment: buf, name: `broll-${cueIndex + 1}.mp4` }] });
    } else {
      await send(ch, `✅ B-roll ${cueIndex + 1} done (${mb} MB — too large).\nVault: Drafts/_synthesis/${path.basename(dir)}/broll-${cueIndex + 1}.mp4`);
    }
  }).catch(e => send(ch, `⚠️ B-roll error: ${e.message}`).catch(() => {}));
}

async function deliverSlowResult(ch, result, { header = "" } = {}) {
  if (result?.skipped) return;
  if (result?.error) { await send(ch, `⚠️ Synthesis error: ${result.error}`); return; }
  const processed = result.processed || [];
  if (!processed.length || processed[0]?.skippedReason) {
    await send(ch, "📰 Synthesis skipped — need ≥2 fast-drafted ideas in the past 7 days.");
    return;
  }
  if (header) await send(ch, header);
  for (const r of processed) {
    if (r.error) { await send(ch, `❌ Synthesis: ${r.error}`); continue; }
    const ideaList = r.ideas_synthesized?.length ? `\nIdeas: ${r.ideas_synthesized.join(", ")}` : "";
    await send(ch, `✅ ${r.file} — ${r.channels.join(", ")}${ideaList}`);
    await sendSynthesisFiles(ch, r.drafts_written);
  }
}

export async function reportSlowResult(result, opts = {}) {
  if (!dmChannel) return;
  await deliverSlowResult(dmChannel, result, opts);
}

async function readIfExists(p) {
  try { return await fs.readFile(p, "utf8"); } catch { return null; }
}

function splitTips(raw) {
  const idx = raw.indexOf(TIPS_DELIMITER);
  if (idx === -1) return [raw.trim(), ""];
  return [raw.slice(0, idx).trim(), raw.slice(idx + TIPS_DELIMITER.length).trim()];
}

async function sendChannel(ch, outDir, label, filename, asDoc) {
  const raw = await readIfExists(path.join(outDir, filename));
  if (raw == null) return;
  const [post, tips] = splitTips(raw);
  try {
    if (asDoc) {
      await ch.send({ content: label, files: [{ attachment: Buffer.from(post, "utf8"), name: filename }] });
    } else {
      await send(ch, `${label}\n\n${post}`, filename);
    }
  } catch (e) { console.error(`Discord send [${label}] failed: ${e.message}`); }
  if (tips) await send(ch, `ℹ️ ${label} tips:\n${tips}`);
}

async function sendDoc(ch, label, filePath) {
  const raw = await readIfExists(filePath);
  if (raw == null) return;
  try {
    await ch.send({ content: label, files: [{ attachment: Buffer.from(raw, "utf8"), name: path.basename(filePath) }] });
  } catch (e) { console.error(`Discord doc [${label}] failed: ${e.message}`); }
}

async function sendImage(ch, imgPath, caption) {
  try { await fs.access(imgPath); } catch { return; }
  try { await ch.send({ content: caption || undefined, files: [imgPath] }); }
  catch (e) { console.error(`Discord image [${path.basename(imgPath)}] failed: ${e.message}`); }
}

async function send(ch, text, fallbackName = "content.md") {
  try {
    if (text.length <= MAX) await ch.send(text);
    else await ch.send({ files: [{ attachment: Buffer.from(text, "utf8"), name: fallbackName }] });
  } catch (e) { console.error(`Discord send failed: ${e.message}`); }
}
