# Dispatch Social

**One idea. Every channel. Delivered to your phone.**

Dispatch Social is a self-hosted AI content pipeline that turns a rough idea note into publish-ready drafts for LinkedIn, X (Twitter), Instagram Reels, YouTube Shorts, dev.to, YouTube scripts, and Reddit — all drafted by Claude, delivered via Telegram or Discord, stored in your Obsidian vault.

No SaaS subscriptions. No platform lock-in. Runs on a $5/month VPS or an AWS EC2 instance.

---

## What it produces

From a single idea note, two pipelines run on a schedule:

**Fast pipeline** (daily, ~3 min per idea via Claude Sonnet):
- LinkedIn post (≤1300 chars, hook + takeaways + closing question)
- 3-5 standalone X posts (different angles: assertion, counterpoint, tip, data, contrarian)
- 3 Instagram Reel / YouTube Short configs (rendered to `.mp4` on demand)
- Hero image (HuggingFace FLUX or Cloudflare SDXL)

**Slow pipeline** (Mon/Thu/Sat, ~8 min synthesis via Claude Opus):
- dev.to article (800+ words, auto-posted as unpublished draft)
- YouTube script (1000+ words, full spoken dialogue with B-roll cues)
- Reddit post (conversational, community-first)
- 2 supporting images

**On-demand video** (via Telegram/Discord bot):
- `/render` — renders any of the 3 reels as a portrait `.mp4`
- `B-roll: <description>` — generates a landscape clip from a freeform visual description
- `/render-broll N` — renders a B-roll cue auto-extracted from the YouTube script

---

## Architecture

```
Your phone (Telegram / Discord)
        ↓ send idea / command
┌───────────────────────────────────────┐
│  drafter container (Node.js)          │
│  ├── Fast pipeline (Sonnet, daily)    │  → vault/Content/Drafts/
│  ├── Slow pipeline (Opus, 3x/week)   │  → vault/Content/Drafts/_synthesis/
│  └── HTTP API  :8088 (localhost only) │
└───────────────────────────────────────┘
        ↓ render job
┌───────────────────────────────────────┐
│  short-video-maker container          │  Pexels + Kokoro TTS + Remotion
│  REST API :3123 (localhost only)      │
└───────────────────────────────────────┘
        ↓ sync
 vault/ directory  ←→  Obsidian (your laptop)
```

Everything stays local. Claude runs via its CLI using your existing Claude Pro subscription — no API key needed.

---

## Prerequisites

| Requirement | Notes |
|---|---|
| Docker + Docker Compose v2 | `docker compose version` must work |
| [Claude Pro](https://claude.ai) subscription | Free tier does not support headless CLI |
| Telegram bot token | From [@BotFather](https://t.me/BotFather) — optional but recommended |
| Discord bot token | From [Discord Developer Portal](https://discord.com/developers) — optional |
| [Pexels API key](https://www.pexels.com/api/) | Free, required for video rendering |
| [HuggingFace token](https://huggingface.co/settings/tokens) | Free tier, required for images |

A Cloudflare Workers AI account is optional (image generation fallback).
A dev.to API key is optional (auto-posts articles as unpublished drafts).

---

## Quick start (5 minutes)

```bash
# 1. Clone
git clone https://github.com/YOUR_USERNAME/dispatch-social
cd dispatch-social

# 2. Configure environment
cp .env.example .env
# Fill in VAULT_PATH, DRAFTER_TOKEN, bot tokens, and API keys
nano .env
chmod 600 .env

# 3. Create vault directories
mkdir -p $(grep VAULT_PATH .env | cut -d= -f2)/{Content/Ideas,Content/Drafts,Analytics,Config}

# 4. Configure your persona
cp persona.example.md $(grep VAULT_PATH .env | cut -d= -f2)/Config/persona.md
nano $(grep VAULT_PATH .env | cut -d= -f2)/Config/persona.md

# 5. Start the drafter and log in to Claude (one-time)
docker compose up -d drafter
docker compose exec drafter claude /login

# 6. Start all services
docker compose up -d

# 7. Test
curl -H "x-drafter-token: $(grep DRAFTER_TOKEN .env | cut -d= -f2)" \
  http://localhost:8088/health
# → {"ok":true}
```

Send an idea to your Telegram/Discord bot, or drop a `.md` file with `status: idea`
into `<vault>/Content/Ideas/` and trigger `/run`.

---

## Configuration

### Persona (`persona.md`)

This is the most important configuration. Copy `persona.example.md` to
`<vault>/Config/persona.md` and describe:

- Who you are and your domain expertise
- Your target audience
- Your voice and tone
- Any example posts you want Claude to learn from

The persona is loaded at runtime — change it anytime without restarting containers.

```markdown
# Your Persona

You are drafting publish-ready content for Alex, a cloud infrastructure engineer
with 12 years of experience in distributed systems and platform engineering.

Audience: platform engineers, SREs, and technical architects at mid-to-large companies.

Voice: practitioner who ships, technical depth without hand-waving, no buzzwords,
light dry humor when it fits. Posts are first-person, direct, no filler.

LinkedIn style: hook on line 1 (challenge an assumption or share a number),
3-4 concrete takeaways, closing question.
```

### Environment variables (`.env`)

See [`.env.example`](.env.example) for the full list with documentation.

Key variables:

| Variable | Required | Description |
|---|---|---|
| `VAULT_PATH` | Yes | Absolute path to your vault on the host |
| `DRAFTER_TOKEN` | Yes | Shared secret for the HTTP endpoints |
| `PERSONA_FILE` | No | Path to persona.md (default: `<vault>/Config/persona.md`) |
| `TELEGRAM_BOT_TOKEN` | Recommended | Telegram bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | Recommended | Your Telegram user/chat ID |
| `DISCORD_BOT_TOKEN` | Optional | Discord bot token |
| `DISCORD_ALLOWED_USER` | Optional | Your Discord user ID |
| `HF_TOKEN` | Recommended | HuggingFace token for FLUX image generation |
| `PEXELS_API_KEY` | For video | Free at pexels.com/api |
| `DEVTO_API_KEY` | Optional | Auto-posts dev.to article drafts |

---

## Scheduling

### Cron (recommended)

```bash
crontab -e
```

```cron
# Fast pipeline — daily at 08:00 UTC
0 8 * * * curl -s -X POST -H "x-drafter-token: TOKEN" http://localhost:8088/run

# Slow pipeline — Mon/Thu/Sat at 09:00 UTC
0 9 * * 1,4,6 curl -s -X POST -H "x-drafter-token: TOKEN" http://localhost:8088/run-weekly
```

### n8n (visual scheduler, optional)

Set `COMPOSE_PROFILES=with-n8n` in `.env` and run `docker compose up -d`.
Access n8n at `http://localhost:5678` via SSH tunnel.

---

## Deployment guides

- [**VPS** (Hetzner, DigitalOcean, Linode, etc.)](docs/deploy-vps.md)
- [**AWS EC2** (including free tier notes)](docs/deploy-aws.md)

---

## Bot commands

See [docs/commands.md](docs/commands.md) for the full reference.

| Command | What it does |
|---|---|
| Send an idea | Draft all channels immediately |
| `/run` | Process pending ideas from the vault |
| `/run-weekly` | Trigger the weekly synthesis manually |
| `/render [N]` | Render reel N as `.mp4` (default: reel 1) |
| `B-roll: <desc>` | Generate a landscape B-roll clip |
| `/render-broll N` | Render B-roll cue N from the last synthesis |
| `/pending` | List ideas waiting to be drafted |
| `/status` | Is a run in progress? |
| `/log` | Recent run history |
| `/last` | Re-send the most recent drafts |

---

## Adding analytics

Drop any analytics export into `<vault>/Analytics/` (`.md`, `.csv`, `.txt`, or `.json`)
and Claude will read it on the next run to align tone and topic with what performs well.

---

## How it works

1. You drop a Markdown file with `status: idea` into `Ideas/`, or send an idea to the bot
2. The fast pipeline (Claude Sonnet) reads the idea and your `persona.md`, drafts all channels, generates images, writes everything to `Drafts/<idea-name>/`
3. The Telegram/Discord bot delivers drafts to your phone
4. When ≥2 ideas have been fast-drafted, the slow pipeline (Claude Opus) synthesises them into long-form content
5. You review in Obsidian and publish manually — nothing is ever posted automatically

Claude runs headless via the `claude -p` CLI using your Claude Pro subscription.
The `claude-auth` Docker volume persists the login token across container rebuilds.

---

## Customization

- **Voice**: edit `persona.md` — no restart needed
- **Channels**: edit the prompts in `drafter/pipeline.js` — `claudeFastDraft` and `claudeSlowDraft`
- **Schedule**: edit the cron expressions or the `SLOW_SCHEDULE_DAYS` constant in `pipeline.js`
- **Video voice**: change `"voice": "bm_george"` in the reels prompt to any [Kokoro voice](https://github.com/gyoridavid/short-video-maker#voices)
- **Add a channel**: add a new key to the JSON prompt and write it to a file in `processFastIdeas()`
- **Skip video**: comment out the `short-video-maker` service in `docker-compose.yml`

---

## Security

- The drafter HTTP port (`8088`) is bound to `127.0.0.1` — never exposed to the internet
- The video maker port (`3123`) is also bound to `127.0.0.1`
- The bot only responds to your own `TELEGRAM_CHAT_ID` / `DISCORD_ALLOWED_USER`
- `.env` is in `.gitignore` — keep it `chmod 600` on the server
- The vault lives outside the repo and is never committed
- The `claude-auth` Docker volume persists your login — treat it like a credential store

---

## Contributing

Issues and PRs are welcome. Please:

1. Open an issue before a large change to align on direction
2. Keep the single-file architecture (no build step, no TypeScript)
3. Test with actual Claude calls before submitting — behaviour depends on prompt wording

---

## License

MIT — see [LICENSE](LICENSE).
