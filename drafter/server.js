// server.js — HTTP trigger layer + bot startup
import express from "express";
import {
  runPipelineLocked, shouldCatchUp, markRanToday,
  runSlowPipeline, shouldRunSlow, markSlowRanToday, isSlowPipelineRunning,
} from "./pipeline.js";
import { startTelegramBot, reportRunResult, reportSlowResult as reportSlowTelegram } from "./telegram.js";
import { startDiscordBot, reportSlowResult as reportSlowDiscord } from "./discord.js";

async function reportSlowResult(result, opts = {}) {
  await reportSlowTelegram(result, opts);
  await reportSlowDiscord(result, opts);
}

const app = express();
app.use(express.json({ limit: "2mb" }));

// Simple shared-secret auth for all endpoints (except /health)
app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (req.headers["x-drafter-token"] !== process.env.DRAFTER_TOKEN)
    return res.status(401).json({ error: "bad token" });
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// POST /run — trigger the fast pipeline (daily: LinkedIn + X + Reels)
// Responds immediately; pipeline runs in background. Safe to call from cron.
app.post("/run", (_req, res) => {
  res.json({ status: "started", message: "Fast pipeline running — check docker logs drafter" });
  runPipelineLocked()
    .then(async (r) => {
      if (r?.skipped) { console.log("Pipeline already running — skipped"); return; }
      console.log("Fast pipeline done:", JSON.stringify(r));
      await markRanToday();
      await reportRunResult(r, { header: "🌅 Daily run complete" });
    })
    .catch(e => console.error("Pipeline error:", e.message));
});

// POST /run-weekly — trigger the slow pipeline (Mon/Thu/Sat: dev.to + YouTube + Reddit)
app.post("/run-weekly", (_req, res) => {
  if (isSlowPipelineRunning()) return res.json({ status: "already_running" });
  res.json({ status: "started", message: "Slow pipeline running — check docker logs drafter" });
  runSlowPipeline()
    .then(async (r) => {
      if (r?.skipped) { console.log("Slow pipeline already running — skipped"); return; }
      console.log("Slow pipeline done:", JSON.stringify(r));
      await markSlowRanToday();
      await reportSlowResult(r, { header: "📰 Weekly synthesis complete" });
    })
    .catch(e => console.error("Slow pipeline error:", e.message));
});

app.listen(8088, "0.0.0.0", () => console.log("drafter listening on :8088"));

startTelegramBot();
startDiscordBot();

// Fast catch-up: run now if today's 8 AM tick was missed (container just started)
(async () => {
  try {
    if (await shouldCatchUp()) {
      console.log("Catch-up: fast pipeline missed scheduled hour — running now.");
      const r = await runPipelineLocked();
      if (!r?.skipped) { await markRanToday(); await reportRunResult(r, { header: "🌅 Catch-up run (missed scheduled hour)" }); }
    }
  } catch (e) { console.error("Fast catch-up failed:", e.message); }
})();

// Slow catch-up: run synthesis now if today is Mon/Thu/Sat and it hasn't run yet
(async () => {
  try {
    if (await shouldRunSlow()) {
      console.log("Catch-up: slow pipeline not yet run today — running now.");
      const r = await runSlowPipeline();
      if (!r?.skipped) { await markSlowRanToday(); await reportSlowResult(r, { header: "📰 Synthesis catch-up" }); }
    }
  } catch (e) { console.error("Slow catch-up failed:", e.message); }
})();
