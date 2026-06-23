# Bot Commands Reference

All commands work identically in both Telegram and Discord.

---

## Drafting

### Send an idea (plain message)

Send any text message longer than 3 words to the bot to save it as a new idea and
immediately trigger the fast pipeline.

```
Why enterprise AI pilots fail at the last mile — the real bottleneck isn't the model,
it's the integration layer.
```

The bot saves the idea to `<vault>/Content/Ideas/` and drafts LinkedIn, X posts, and
reels in the background (takes 2-5 minutes via Claude Sonnet).

---

### `/run`

Process all ideas currently in the vault with `status: idea`. Use this when you've
added ideas directly in Obsidian rather than through the bot.

---

### `/run-weekly`

Trigger the slow pipeline manually. Gathers all `fast-drafted` ideas from the past
7 days and synthesises them into a dev.to article, YouTube script, and Reddit post
(takes 5-10 minutes via Claude Opus).

Runs automatically on Mon/Thu/Sat at the scheduled hour.

---

## Video rendering

### `/render`

Renders reel 1 from the most recent fast-drafted idea as an `.mp4` file using
[short-video-maker](https://github.com/gyoridavid/short-video-maker).

Requires `PEXELS_API_KEY` and the short-video-maker container running.

```
/render      → reel 1
/render 2    → reel 2
/render 3    → reel 3
```

The video is delivered directly to the chat (~30 min). Telegram: up to 50 MB delivered
in chat, larger files → vault path. Discord: up to 8 MB, larger files → vault path.

---

### `B-roll: <description>`

Generate a landscape (16:9) B-roll clip from a freeform visual description. Claude Haiku
converts the description into Pexels scene queries; the clip is rendered without
narration so you can add your own voiceover in post.

```
B-roll: fast montage of a network tower, a glowing data center aisle, a phone screen with an AI assistant typing
```

The clip is delivered to the chat when ready (~30 min).

---

### `/render-broll N`

Render B-roll cue N extracted from the last weekly synthesis YouTube script.
After each `/run-weekly`, the bot lists all `[B-roll: ...]` cues found in the script —
use this command to render any of them.

```
/render-broll 1    → render first cue
/render-broll 3    → render third cue
```

---

## Status & history

### `/status`

Shows whether a pipeline run is currently in progress.

### `/pending`

Lists all ideas currently waiting to be drafted (`status: idea`).

### `/log`

Shows the last 5 pipeline run entries from the run log.

### `/last`

Re-sends the most recently drafted content (all files: LinkedIn, X posts, reels, images, notes).

---

## Triggering via HTTP

You can also trigger the pipeline from cron, n8n, or any HTTP client:

```bash
# Fast pipeline
curl -s -X POST \
  -H "x-drafter-token: YOUR_TOKEN" \
  http://localhost:8088/run

# Slow pipeline (synthesis)
curl -s -X POST \
  -H "x-drafter-token: YOUR_TOKEN" \
  http://localhost:8088/run-weekly

# Health check (no auth required)
curl -s http://localhost:8088/health
```

---

## Idea note format

Ideas are plain Markdown files in `<vault>/Content/Ideas/` with a YAML front matter status field:

```markdown
---
status: idea
---

# Your idea title

Raw thoughts, bullet points, links, code snippets, hot takes.
Everything here becomes context for Claude.
```

Status values:
- `idea` — picked up by the next fast pipeline run
- `fast-drafted` — LinkedIn + X + reels have been drafted; eligible for synthesis
- `fully-drafted` — included in a weekly synthesis run

---

## Analytics

Drop any `.md`, `.csv`, `.txt`, or `.json` file into `<vault>/Analytics/` and
Claude will read it automatically on the next run — use it to paste your platform
analytics so drafts align with what's performing well.
