# Deploying The Laterbase

The Laterbase runs as one Docker container on the VPS. Caddy, which already
serves the website, passes `https://laterbase.pstrong.co.uk` through to it and
looks after the certificate. The container is only reachable from the server
itself, and your tasks live in one file, `/opt/laterbase/data/laterbase.db`.

It needs its own subdomain rather than a path such as `pstrong.co.uk/laterbase`:
the app and Claude's connector both expect to sit at the root of a domain.

The code comes from your GitHub repository. Your tasks, password and settings
never go into it (`data/` is in `.gitignore`): you set them up in the browser
once it's running.

Commands marked **laptop** run in this project folder on your own machine;
everything else runs on the VPS. Replace `you@pstrong.co.uk` with how you SSH
in, and `YOUR-GITHUB-NAME` with your GitHub username.

## 1. Point the subdomain at the VPS

At your DNS provider, add an `A` record for `laterbase` pointing at the VPS's
IPv4 address (and an `AAAA` record for its IPv6 address, if it has one). Check
it has spread before step 7, because Caddy needs it to get the certificate:

```bash
dig +short laterbase.pstrong.co.uk
```

## 2. Check Docker and git are installed

```bash
docker compose version && git --version
```

If Docker is missing, install Docker Engine for your Linux version following
https://docs.docker.com/engine/install/, then let your user run it (log out and
back in afterwards):

```bash
sudo usermod -aG docker $USER
```

## 3. Put the code on GitHub

On github.com, create a new **private** repository called `the-laterbase`,
with no README, licence or .gitignore (or, in GitHub Desktop, use "Publish
repository" with "Keep this code private" ticked, and skip the commands below).

**Laptop:**

```bash
git remote add origin git@github.com:YOUR-GITHUB-NAME/the-laterbase.git
```

```bash
git push -u origin main
```

## 4. Let the VPS read the repository

The VPS gets its own key that can only read this one repository. Make it:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/laterbase_deploy -N "" -C "laterbase VPS"
```

```bash
cat ~/.ssh/laterbase_deploy.pub
```

On GitHub, open the repository → Settings → Deploy keys → Add deploy key.
Title it "VPS", paste the line, and leave "Allow write access" **unticked**.

Tell SSH to use that key for the repository:

```bash
printf '\nHost github-laterbase\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/laterbase_deploy\n  IdentitiesOnly yes\n' >> ~/.ssh/config
```

(If you made the repository public, skip this step and clone with
`https://github.com/YOUR-GITHUB-NAME/the-laterbase.git` below.)

## 5. Clone it

```bash
sudo mkdir -p /opt/laterbase && sudo chown $USER: /opt/laterbase
```

```bash
git clone github-laterbase:YOUR-GITHUB-NAME/the-laterbase.git /opt/laterbase
```

The first time, SSH asks whether to trust github.com: compare the fingerprint
with the ones listed on GitHub's "GitHub's SSH key fingerprints" page before
typing `yes`.

## 6. Start it

```bash
cd /opt/laterbase && mkdir -p data && sudo chown 1000:1000 data && docker compose up -d --build
```

The `chown` hands the `data` folder (your tasks) to the container's user. After
a few seconds `docker compose ps` should say `healthy`. It restarts by itself if
it crashes or the server reboots.

## 7. Add it to Caddy

Add this to your Caddyfile (usually `/etc/caddy/Caddyfile`), next to the
website's block:

```
laterbase.pstrong.co.uk {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8787
}
```

Check it, then reload Caddy (the website stays up):

```bash
caddy validate --config /etc/caddy/Caddyfile
```

```bash
sudo systemctl reload caddy
```

**If Caddy itself runs in Docker**, `127.0.0.1` means Caddy's own container.
Put both on one network instead, in a file `compose.override.yaml` next to
`compose.yaml` (it's in `.gitignore`, so updates won't touch it):

```yaml
networks:
  default:
    name: caddy
    external: true
```

(using the name of Caddy's network, from `docker network ls`), run
`docker compose up -d`, and use `reverse_proxy laterbase:8787` in the
Caddyfile.

## 8. Finish in your browser

Open https://laterbase.pstrong.co.uk. The setup screens walk you through:

1. **The setup code**, which proves it's you and not someone who found the new
   address first. Show it with:

   ```bash
   cd /opt/laterbase && docker compose logs laterbase
   ```

   A new code is made each time the container restarts; use the newest.
2. **Your password.** Let your browser or password manager save it.
3. **The address**: check it says `https://laterbase.pstrong.co.uk`.
4. **Your list**: paste your Obsidian list in, preview it, import it (or skip).
5. **Claude**: it shows the address to give Claude and the exact steps for the
   Claude app and Claude Code, and ticks over to "connected" when Claude is in.

Then, on your phone, open the same address and use "Add to Home Screen".

Everything from setup can be changed later on the **Settings** tab: connecting
Claude and disconnecting apps, importing another list, your password, the
address, API tokens for scripts, and downloading a backup.

## 9. Nightly backups

Settings → Backup downloads a copy whenever you like. To also keep one every
night at 3am on the server (the newest 30, in `data/backups/`):

```bash
crontab -e
```

and add:

```
0 3 * * * cd /opt/laterbase && docker compose exec -T laterbase node src/cli/backup.ts >/dev/null
```

A backup on the same server won't survive losing the server, so now and then
download one from Settings, or pull them all to your laptop (**laptop**):

```bash
rsync -av you@pstrong.co.uk:/opt/laterbase/data/backups/ ~/laterbase-backups/
```

**To restore** a backup:

```bash
cd /opt/laterbase && docker compose stop
```

```bash
sudo cp data/backups/laterbase-2026-12-02T030000.db data/laterbase.db && sudo rm -f data/laterbase.db-wal data/laterbase.db-shm && sudo chown 1000:1000 data/laterbase.db
```

```bash
docker compose start
```

## Updating

**Laptop** — commit your changes and push them:

```bash
git push
```

Then on the VPS, fetch them, rebuild and restart (a few seconds of downtime;
your data and settings are untouched):

```bash
cd /opt/laterbase && git pull --ff-only && docker compose up -d --build && docker image prune -f
```

## Optional: fixed settings

You don't need a settings file: everything is set in the browser. If you'd
rather fix the address or a script token on the server, put them in
`/opt/laterbase/.env` (ignored by git) and run `docker compose up -d`:

```
LATERBASE_PUBLIC_URL=https://laterbase.pstrong.co.uk
LATERBASE_API_TOKEN=a-long-random-string
```

To let Claude read pasted lists in any format, the easiest way is Settings →
AI help in the web app: paste a Claude API key from
platform.claude.com/settings/keys, and it's checked with Claude before it's
saved. It's stored in the database on your server and left out of downloaded
backups, so after restoring one of those, paste it again (the nightly copies
kept on the server include it). If you'd rather keep it in `.env`, this wins
over Settings:

```
ANTHROPIC_API_KEY=sk-ant-...
```

It uses Claude Haiku 5.5 by default (`LATERBASE_AI_MODEL` changes it). What
Claude reads is always shown to you to check before anything is added.

## When something's wrong

| Symptom | Look at |
|---|---|
| Caddy shows a 502 error | `docker compose ps` and `docker compose logs --tail 50`: the container isn't running |
| Container keeps restarting with "permission denied" or "unable to open database" | `sudo chown -R 1000:1000 /opt/laterbase/data` |
| Caddy can't get a certificate | The DNS record from step 1; `journalctl -u caddy --since "10 min ago"` |
| The setup code doesn't work | Use the newest one in `docker compose logs laterbase`; `docker compose restart` makes a fresh one |
| Claude's connector won't connect | Settings → Web address should be the https:// address; Claude can't reach `http://` or `localhost` |
| "Too many attempts" | Wait 15 minutes; it allows 10 wrong tries per 15 minutes per address |
| Forgotten password | `docker compose exec laterbase node src/cli/set-password.ts` (the sign-in page shows this too) |

Logs as they happen:

```bash
docker compose logs -f
```
