# Deploying Dispatch Social on AWS EC2

Same Docker Compose stack as the VPS deploy — only the server provisioning steps differ.

## Instance sizing

| Use case | Instance type | Free tier? | Notes |
|---|---|---|---|
| Text only (no video) | t2.micro / t3.micro | Yes (12 mo) | 1 GB RAM — no short-video-maker |
| With video rendering | t3.small | No | 2 GB RAM — minimum for video |
| Recommended | t3.medium | No | 4 GB RAM — smooth rendering |

> **Free tier note:** t2.micro (1 GB RAM) can run the text pipeline (LinkedIn + X + images)
> without issues. Video rendering with short-video-maker requires ~2 GB and will OOM
> on a t2.micro. Add a 2 GB swap file if you need video on a small instance.

---

## Step 1 — Launch an EC2 instance

1. Open **EC2 → Launch Instance** in the AWS console
2. Name: `dispatch-social`
3. AMI: **Ubuntu Server 24.04 LTS** (x86_64)
4. Instance type: `t3.medium` (or your choice above)
5. Key pair: create or select an existing one (download the `.pem` file)
6. Network settings:
   - Allow **SSH (22)** from your IP only — **not** from `0.0.0.0/0`
   - Do NOT open any other ports to the internet
7. Storage: **20 GB gp3** on the root volume (increase to 30-40 GB if doing heavy video)
8. Click **Launch**

---

## Step 2 — (Optional) Separate EBS volume for vault

Using a dedicated EBS volume means you can snapshot, resize, or move the vault
independently of the instance:

1. EC2 → Volumes → **Create Volume**
   - Type: `gp3`, Size: `20 GB`, same AZ as your instance
2. EC2 → Volumes → select the volume → **Actions → Attach Volume** → select your instance
3. SSH in and format/mount it:

```bash
# Find the device (usually /dev/xvdf or /dev/nvme1n1)
lsblk

# Format (first time only)
sudo mkfs.ext4 /dev/xvdf

# Mount
sudo mkdir -p /data/vault
sudo mount /dev/xvdf /data/vault

# Persist mount across reboots
echo '/dev/xvdf /data/vault ext4 defaults,nofail 0 2' | sudo tee -a /etc/fstab
```

Set `VAULT_PATH=/data/vault` in your `.env`.

---

## Step 3 — Install Docker

SSH into your instance:

```bash
ssh -i your-key.pem ubuntu@<your-ec2-public-ip>
```

Then:

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker ubuntu
# Log out and back in
docker --version
docker compose version
```

---

## Step 4 — Add swap (t2.micro / t3.small only)

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## Step 5 — Deploy Dispatch Social

From here, the steps are identical to the VPS guide:

```bash
mkdir -p /home/ubuntu/dispatch
cd /home/ubuntu/dispatch

git clone https://github.com/YOUR_USERNAME/dispatch-social .

mkdir -p /data/vault/Content/Ideas
mkdir -p /data/vault/Content/Drafts
mkdir -p /data/vault/Analytics
mkdir -p /data/vault/Config

cp .env.example .env
nano .env            # set VAULT_PATH=/data/vault, fill in tokens
chmod 600 .env

cp persona.example.md /data/vault/Config/persona.md
nano /data/vault/Config/persona.md

docker compose up -d drafter
docker compose exec drafter claude /login
```

Verify:

```bash
curl -s -H "x-drafter-token: $(grep DRAFTER_TOKEN .env | cut -d= -f2)" \
  http://localhost:8088/health
```

---

## Step 6 — Start all services + cron

```bash
docker compose up -d

crontab -e
```

```cron
0 8 * * * curl -s -X POST -H "x-drafter-token: YOUR_TOKEN" http://localhost:8088/run
0 9 * * 1,4,6 curl -s -X POST -H "x-drafter-token: YOUR_TOKEN" http://localhost:8088/run-weekly
```

---

## Security notes

- The drafter port (8088) is bound to `127.0.0.1` and is never exposed externally.
- Keep your security group to **SSH from your IP only**.
- Rotate your `DRAFTER_TOKEN` periodically; it's the only auth on the HTTP endpoints.
- Store your `.env` with `chmod 600` — it contains all your API keys.
- Enable **EC2 Instance Connect** or use a bastion if you need teamwork access.

---

## Cost estimate (us-east-1, on-demand)

| Resource | Cost/month |
|---|---|
| t3.medium (2 vCPU, 4 GB) | ~$30 |
| t3.small (2 vCPU, 2 GB) | ~$15 |
| 20 GB gp3 EBS | ~$1.60 |
| Data transfer (minimal) | <$1 |

Use a **t3.medium Reserved Instance** (1-year, no upfront) to cut the compute cost to ~$14/month.

For free tier users on t2.micro: the text pipeline works fine; skip `short-video-maker` by
commenting it out of `docker-compose.yml`.

---

## Updating

```bash
cd /home/ubuntu/dispatch
git pull
docker compose build drafter
docker compose up -d drafter
```
