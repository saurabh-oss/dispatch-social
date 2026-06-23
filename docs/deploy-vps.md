# Deploying Dispatch Social on a VPS

Tested on Ubuntu 24.04 LTS. Works on any provider (Hetzner, DigitalOcean, Linode, Vultr, etc.).

## Recommended specs

| Use case | Instance | RAM | Notes |
|---|---|---|---|
| Text only (no video) | CX21 / Nanosode | 2 GB | No short-video-maker |
| With video rendering | CX22 / Basic-2GB | 4 GB | short-video-maker needs ~2 GB peak |
| High-volume | CX32 / CPU-Optimized | 8 GB | Multiple renders in parallel |

The Hetzner CX22 (2 vCPU, 4 GB RAM, ~€5/month) hits the sweet spot.

---

## Step 1 — Server provisioning

1. Create a new server (Ubuntu 24.04 LTS, SSH key auth only)
2. SSH in and harden it:

```bash
# Disable password auth
sed -i 's/#PasswordAuthentication yes/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl restart sshd

# Firewall: SSH only
ufw allow 22/tcp
ufw enable
```

3. Create a deploy user (optional but recommended):

```bash
adduser dispatch
usermod -aG sudo dispatch
```

---

## Step 2 — Install Docker

```bash
curl -fsSL https://get.docker.com | sh
# Add your user to the docker group
usermod -aG docker $USER
# Log out and back in, then verify
docker --version
docker compose version
```

---

## Step 3 — Deploy Dispatch Social

```bash
# Choose a directory
mkdir -p /opt/dispatch
cd /opt/dispatch

# Clone the repo
git clone https://github.com/YOUR_USERNAME/dispatch-social .

# Create your vault directory
mkdir -p /opt/dispatch/vault/Content/Ideas
mkdir -p /opt/dispatch/vault/Content/Drafts
mkdir -p /opt/dispatch/vault/Analytics
mkdir -p /opt/dispatch/vault/Config

# Copy and fill in your .env
cp .env.example .env
nano .env   # fill in VAULT_PATH, tokens, etc.
chmod 600 .env

# Copy and fill in your persona
cp persona.example.md /opt/dispatch/vault/Config/persona.md
nano /opt/dispatch/vault/Config/persona.md
```

---

## Step 4 — First-time Claude login

```bash
# Build and start
docker compose up -d drafter

# Authenticate Claude (one-time — the token persists in the claude-auth volume)
docker compose exec drafter claude /login
```

Follow the browser link printed in the terminal. Once authenticated, Claude Code is
ready for all future runs without re-authentication.

Verify:

```bash
curl -s -H "x-drafter-token: $(grep DRAFTER_TOKEN .env | cut -d= -f2)" \
  http://localhost:8088/health
# → {"ok":true}
```

---

## Step 5 — Start all services

```bash
docker compose up -d
docker compose ps
```

You should see `drafter` and `short-video-maker` running.

---

## Step 6 — Set up the daily cron job

The drafter exposes `/run` (fast pipeline) and `/run-weekly` (slow pipeline).
Use cron to trigger them on schedule:

```bash
crontab -e
```

Add these lines (adjust times for your timezone — these are UTC):

```cron
# Fast pipeline: every day at 08:00 UTC (adjust for your timezone)
0 8 * * * curl -s -X POST -H "x-drafter-token: YOUR_TOKEN" http://localhost:8088/run >> /var/log/dispatch-run.log 2>&1

# Slow pipeline: Mon/Thu/Sat at 09:00 UTC
0 9 * * 1,4,6 curl -s -X POST -H "x-drafter-token: YOUR_TOKEN" http://localhost:8088/run-weekly >> /var/log/dispatch-run.log 2>&1
```

Replace `YOUR_TOKEN` with the value of `DRAFTER_TOKEN` from your `.env`.

---

## Updating

```bash
cd /opt/dispatch
git pull
docker compose build drafter
docker compose up -d drafter
```

---

## Useful commands

```bash
# Live logs
docker compose logs -f drafter
docker compose logs -f short-video-maker

# Restart a service
docker compose restart drafter

# Rebuild after code changes
docker compose build drafter && docker compose up -d drafter

# Trigger a manual run
curl -X POST -H "x-drafter-token: YOUR_TOKEN" http://localhost:8088/run
curl -X POST -H "x-drafter-token: YOUR_TOKEN" http://localhost:8088/run-weekly
```

---

## Syncing the vault to your laptop (optional)

The vault is just a directory of Markdown files — sync it with Obsidian Sync, Syncthing, or rsync:

```bash
# rsync from laptop (pull)
rsync -avz --delete user@your-server:/opt/dispatch/vault/ ~/Documents/MyVault/

# Syncthing: install on both ends, share the vault folder
```
