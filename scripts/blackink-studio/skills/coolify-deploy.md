# Coolify + GitHub Deploy Playbook (`blackink-deploy`)

**CRITICAL RULE:** NEVER hand-craft `curl` calls to Coolify's `/api/v1/applications` endpoint (it returns 404 — Coolify requires typed endpoints like `/api/v1/applications/public`) and NEVER ask the user for tokens if `~/.config/ingine/deploy.json` is already configured.

ALWAYS use the pre-installed CLI **`~/.local/bin/blackink-deploy`** inside the active project directory:

## 1. First-Time Deploy (Create GitHub Repo + Push + Create Coolify App + Deploy)
```bash
~/.local/bin/blackink-deploy up --name <slug>
```
What this single command does automatically:
- Generates `Dockerfile` and `.gitignore` if missing (or uses your existing `Dockerfile`)
- Creates the GitHub repository (or reuses it if it already exists) and pushes `main` without ever saving tokens in `.git/config`
- Auto-detects the Coolify server UUID, creates/reuses the Coolify project, creates the application via the exact Coolify v1 endpoint (`POST /api/v1/applications/public` or `private-github-app`), triggers `instant_deploy: true`, and waits until the build finishes
- Saves `.blackink-deploy.json` (UUIDs + URL, no secrets) in the project folder and returns JSON with `repo_url`, `app_uuid`, `fqdn` (live URL), and `status`

Optional flags:
- `--project <name>` — Coolify project name (defaults to `--name`)
- `--port <num>` — container port (auto-detected from `Dockerfile` `EXPOSE` or `80`)
- `--domain https://app.example.com` — optional custom domain
- `--public` / `--private` — override default visibility

## 2. Subsequent Updates (Commit + Push + Trigger Coolify Redeploy)
When the project already has `.blackink-deploy.json` and the user asks to update/redeploy production:
```bash
~/.local/bin/blackink-deploy update -m "brief description of changes"
```
- Commits all changes, pushes to GitHub, triggers `GET /api/v1/deploy?uuid=<app_uuid>`, waits for the build, and returns JSON with the new `commit`, `status`, and `fqdn`.
- Add `--force` only if a clean Docker rebuild without cache is needed.

## 3. Check Deployment Status & Live URL
```bash
~/.local/bin/blackink-deploy status
```

## 4. If Credentials Are Missing
Only if `blackink-deploy` reports missing `coolify_token` or `github_token`, ask the user for them and save once via:
```bash
~/.local/bin/blackink-deploy configure --coolify-url http://127.0.0.1:8000 --coolify-token "<TOKEN>" --github-token "<GH_TOKEN>" --github-owner "<OWNER>"
```
Never print tokens back to the user or write them into project files.
