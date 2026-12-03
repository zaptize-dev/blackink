#!/usr/bin/env python3
"""Deterministic GitHub + Coolify deployment CLI for BlackInk Studio.

Zero external dependencies (Python 3 standard library only).
Credentials are stored outside git in ~/.config/ingine/deploy.json (chmod 600)
or supplied via COOLIFY_URL, COOLIFY_TOKEN, GITHUB_TOKEN, GITHUB_OWNER env vars.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

CONFIG_PATH = Path(os.environ.get("BLACKINK_DEPLOY_CONFIG", str(Path.home() / ".config" / "ingine" / "deploy.json")))
STATE_FILENAME = ".blackink-deploy.json"


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9-]+", "-", name.strip().lower()).strip("-")
    return slug or "blackink-app"


def load_config() -> dict[str, Any]:
    cfg: dict[str, Any] = {
        "coolify_url": "http://127.0.0.1:8000",
        "coolify_token": "",
        "github_token": "",
        "github_owner": "",
        "default_visibility": "public",
        "default_server_uuid": "",
        "default_environment": "production",
        "github_app_uuid": "",
    }
    if CONFIG_PATH.is_file():
        try:
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                cfg.update({k: v for k, v in data.items() if v is not None})
        except Exception as exc:
            raise RuntimeError(f"Failed to read {CONFIG_PATH}: {exc}") from exc

    env_map = {
        "COOLIFY_URL": "coolify_url",
        "COOLIFY_TOKEN": "coolify_token",
        "GITHUB_TOKEN": "github_token",
        "GITHUB_OWNER": "github_owner",
        "COOLIFY_SERVER_UUID": "default_server_uuid",
        "COOLIFY_GITHUB_APP_UUID": "github_app_uuid",
    }
    for env_key, cfg_key in env_map.items():
        if os.environ.get(env_key):
            cfg[cfg_key] = os.environ[env_key].strip()

    cfg["coolify_url"] = str(cfg.get("coolify_url", "http://127.0.0.1:8000")).rstrip("/")
    return cfg


def save_config(cfg: dict[str, Any]) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    os.chmod(CONFIG_PATH, 0o600)


def _http_json(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    payload: dict[str, Any] | None = None,
    timeout: float = 30.0,
) -> tuple[int, Any]:
    req_headers = {"Accept": "application/json", "User-Agent": "blackink-deploy/1.0"}
    if headers:
        req_headers.update(headers)
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw) if raw.strip() else {}
            except json.JSONDecodeError:
                return resp.status, raw.strip()
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            body: Any = json.loads(raw) if raw.strip() else {"message": err.reason}
        except json.JSONDecodeError:
            body = {"message": raw.strip() or str(err.reason)}
        return err.code, body


def coolify_req(
    cfg: dict[str, Any],
    endpoint: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    timeout: float = 30.0,
) -> tuple[int, Any]:
    token = cfg.get("coolify_token", "").strip()
    if not token:
        raise RuntimeError(
            f"Coolify token not configured. Run 'blackink-deploy configure --coolify-token <TOKEN>' "
            f"or set COOLIFY_TOKEN (config path: {CONFIG_PATH})."
        )
    url = f"{cfg['coolify_url']}{endpoint}"
    return _http_json(
        url,
        method=method,
        headers={"Authorization": f"Bearer {token}"},
        payload=payload,
        timeout=timeout,
    )


def github_req(
    cfg: dict[str, Any],
    endpoint: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
) -> tuple[int, Any]:
    token = cfg.get("github_token", "").strip()
    if not token:
        raise RuntimeError(
            f"GitHub token not configured. Run 'blackink-deploy configure --github-token <TOKEN>' "
            f"or set GITHUB_TOKEN (config path: {CONFIG_PATH})."
        )
    url = f"https://api.github.com{endpoint}"
    return _http_json(
        url,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        payload=payload,
    )


def _run_git(project_dir: Path, args: list[str], *, github_token: str = "", check: bool = True) -> subprocess.CompletedProcess:
    cmd = ["git", "-C", str(project_dir)]
    if github_token:
        basic = base64.b64encode(f"x-access-token:{github_token}".encode("utf-8")).decode("ascii")
        cmd.extend(["-c", f"http.https://github.com/.extraHeader=Authorization: Basic {basic}"])
    cmd.extend(args)
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if check and proc.returncode != 0:
        err = (proc.stderr or proc.stdout).strip()
        if github_token:
            err = err.replace(github_token, "***")
        raise RuntimeError(f"git {' '.join(args)} failed (exit {proc.returncode}): {err}")
    return proc


def _detect_exposed_port(project_dir: Path) -> str:
    dockerfile = project_dir / "Dockerfile"
    if dockerfile.is_file():
        for line in dockerfile.read_text(encoding="utf-8", errors="ignore").splitlines():
            m = re.match(r"^\s*EXPOSE\s+(\d+)", line, flags=re.IGNORECASE)
            if m:
                return m.group(1)
    pkg = project_dir / "package.json"
    if pkg.is_file():
        return "3000"
    return "80"


def _ensure_deploy_files(project_dir: Path, port: str) -> list[str]:
    created: list[str] = []
    gitignore = project_dir / ".gitignore"
    ignore_entries = [".env", ".env.local", "node_modules/", STATE_FILENAME, "__pycache__/", ".DS_Store"]
    if gitignore.is_file():
        existing = gitignore.read_text(encoding="utf-8", errors="ignore")
        missing = [e for e in ignore_entries if e not in existing.splitlines()]
        if missing:
            sep = "" if existing.endswith("\n") or not existing else "\n"
            gitignore.write_text(existing + sep + "\n".join(missing) + "\n", encoding="utf-8")
    else:
        gitignore.write_text("\n".join(ignore_entries) + "\n", encoding="utf-8")
        created.append(".gitignore")

    dockerfile = project_dir / "Dockerfile"
    if not dockerfile.is_file():
        if (project_dir / "package.json").is_file():
            dockerfile.write_text(
                f"FROM node:20-alpine\n"
                f"WORKDIR /app\n"
                f"COPY package*.json ./\n"
                f"RUN npm ci --omit=dev || npm install --omit=dev\n"
                f"COPY . .\n"
                f"EXPOSE {port}\n"
                f'CMD ["npm", "start"]\n',
                encoding="utf-8",
            )
        else:
            dockerfile.write_text(
                "FROM nginx:alpine\n"
                "COPY . /usr/share/nginx/html\n"
                "EXPOSE 80\n"
                'CMD ["nginx", "-g", "daemon off;"]\n',
                encoding="utf-8",
            )
        created.append("Dockerfile")
    return created


def _ensure_github_repo(cfg: dict[str, Any], repo_name: str, private: bool, description: str = "") -> tuple[str, str]:
    owner = cfg.get("github_owner", "").strip()
    if not owner:
        status, user_data = github_req(cfg, "/user")
        if status != 200 or not isinstance(user_data, dict) or not user_data.get("login"):
            raise RuntimeError(f"Failed to resolve GitHub authenticated user (HTTP {status}): {user_data}")
        owner = str(user_data["login"])

    # Check if repo already exists
    status, existing = github_req(cfg, f"/repos/{owner}/{repo_name}")
    if status == 200 and isinstance(existing, dict):
        return owner, str(existing.get("html_url") or f"https://github.com/{owner}/{repo_name}")

    # Determine if owner is the authenticated user or an org
    u_status, u_data = github_req(cfg, "/user")
    auth_login = str(u_data.get("login", "")) if u_status == 200 and isinstance(u_data, dict) else ""
    payload = {"name": repo_name, "private": private, "auto_init": False}
    if description:
        payload["description"] = description

    if auth_login.lower() == owner.lower() or not auth_login:
        endpoint = "/user/repos"
    else:
        endpoint = f"/orgs/{owner}/repos"

    c_status, c_data = github_req(cfg, endpoint, method="POST", payload=payload)
    if c_status not in (200, 201):
        raise RuntimeError(f"Failed to create GitHub repo {owner}/{repo_name} (HTTP {c_status}): {c_data}")
    return owner, str(c_data.get("html_url") or f"https://github.com/{owner}/{repo_name}")


def _git_push_project(project_dir: Path, repo_url: str, branch: str, commit_msg: str, github_token: str) -> str:
    if not (project_dir / ".git").is_dir():
        _run_git(project_dir, ["init", "-b", branch])

    # Ensure local git author identity exists
    name_proc = _run_git(project_dir, ["config", "user.name"], check=False)
    if not name_proc.stdout.strip():
        _run_git(project_dir, ["config", "user.name", "BlackInk Studio"])
    email_proc = _run_git(project_dir, ["config", "user.email"], check=False)
    if not email_proc.stdout.strip():
        _run_git(project_dir, ["config", "user.email", "studio@blackink.local"])

    remote_url = repo_url if repo_url.endswith(".git") else f"{repo_url}.git"
    rem_proc = _run_git(project_dir, ["remote", "get-url", "origin"], check=False)
    if rem_proc.returncode == 0:
        if rem_proc.stdout.strip() != remote_url:
            _run_git(project_dir, ["remote", "set-url", "origin", remote_url])
    else:
        _run_git(project_dir, ["remote", "add", "origin", remote_url])

    _run_git(project_dir, ["branch", "-M", branch])
    _run_git(project_dir, ["add", "-A"])
    diff_proc = _run_git(project_dir, ["diff", "--cached", "--quiet"], check=False)
    if diff_proc.returncode != 0:
        _run_git(project_dir, ["commit", "-m", commit_msg])

    _run_git(project_dir, ["push", "-u", "origin", branch], github_token=github_token)
    sha = _run_git(project_dir, ["rev-parse", "--short", "HEAD"]).stdout.strip()
    return sha


def _resolve_server_uuid(cfg: dict[str, Any]) -> str:
    if cfg.get("default_server_uuid"):
        return str(cfg["default_server_uuid"])
    status, servers = coolify_req(cfg, "/api/v1/servers")
    if status != 200 or not isinstance(servers, list) or not servers:
        raise RuntimeError(f"Failed to list Coolify servers (HTTP {status}): {servers}")
    for srv in servers:
        if isinstance(srv, dict) and srv.get("is_coolify_host") and srv.get("uuid"):
            return str(srv["uuid"])
    return str(servers[0]["uuid"])


def _ensure_coolify_project(cfg: dict[str, Any], project_name: str) -> str:
    status, projects = coolify_req(cfg, "/api/v1/projects")
    if status != 200 or not isinstance(projects, list):
        raise RuntimeError(f"Failed to list Coolify projects (HTTP {status}): {projects}")
    for proj in projects:
        if isinstance(proj, dict) and str(proj.get("name", "")).lower() == project_name.lower():
            return str(proj["uuid"])
    c_status, created = coolify_req(
        cfg,
        "/api/v1/projects",
        method="POST",
        payload={"name": project_name, "description": f"Deployed via blackink-deploy"},
    )
    if c_status not in (200, 201) or not isinstance(created, dict) or not created.get("uuid"):
        raise RuntimeError(f"Failed to create Coolify project '{project_name}' (HTTP {c_status}): {created}")
    return str(created["uuid"])


def _find_existing_app(cfg: dict[str, Any], repo_url: str, app_name: str) -> dict[str, Any] | None:
    status, apps = coolify_req(cfg, "/api/v1/applications")
    if status != 200 or not isinstance(apps, list):
        return None
    norm_repo = repo_url.rstrip("/").removesuffix(".git").lower()
    for app in apps:
        if not isinstance(app, dict):
            continue
        app_repo = str(app.get("git_repository") or "").rstrip("/").removesuffix(".git").lower()
        if app_repo == norm_repo or str(app.get("name") or "").lower() == app_name.lower():
            return app
    return None


def _trigger_deploy(cfg: dict[str, Any], app_uuid: str, force: bool = False) -> str:
    query = urllib.parse.urlencode({"uuid": app_uuid, "force": "true" if force else "false"})
    status, data = coolify_req(cfg, f"/api/v1/deploy?{query}")
    if status not in (200, 201):
        raise RuntimeError(f"Failed to trigger Coolify deploy for {app_uuid} (HTTP {status}): {data}")
    if isinstance(data, dict):
        deps = data.get("deployments")
        if isinstance(deps, list) and deps and isinstance(deps[0], dict):
            return str(deps[0].get("deployment_uuid", ""))
    return ""


def _wait_for_app(cfg: dict[str, Any], app_uuid: str, deployment_uuid: str = "", timeout_sec: int = 180) -> tuple[str, str]:
    deadline = time.monotonic() + timeout_sec
    last_status = "starting"
    fqdn = ""
    while time.monotonic() < deadline:
        if deployment_uuid:
            d_code, d_data = coolify_req(cfg, f"/api/v1/deployments/{deployment_uuid}")
            if d_code == 200 and isinstance(d_data, dict):
                dep_st = str(d_data.get("status", "")).lower()
                if dep_st in ("finished", "failed", "cancelled", "cancelled-by-user"):
                    last_status = dep_st
                    a_code, a_data = coolify_req(cfg, f"/api/v1/applications/{app_uuid}")
                    if a_code == 200 and isinstance(a_data, dict):
                        fqdn = str(a_data.get("fqdn") or "")
                        if dep_st == "finished":
                            last_status = str(a_data.get("status") or "finished")
                    return last_status, fqdn
        a_code, a_data = coolify_req(cfg, f"/api/v1/applications/{app_uuid}")
        if a_code == 200 and isinstance(a_data, dict):
            fqdn = str(a_data.get("fqdn") or "")
            app_st = str(a_data.get("status") or "").lower()
            if app_st:
                last_status = app_st
            if not deployment_uuid and app_st.startswith("running"):
                return app_st, fqdn
        time.sleep(3.0)
    return last_status, fqdn


def cmd_configure(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    if args.coolify_url:
        cfg["coolify_url"] = args.coolify_url.rstrip("/")
    if args.coolify_token:
        cfg["coolify_token"] = args.coolify_token.strip()
    if args.github_token:
        cfg["github_token"] = args.github_token.strip()
    if args.github_owner:
        cfg["github_owner"] = args.github_owner.strip()
    if args.visibility:
        cfg["default_visibility"] = args.visibility
    if args.server_uuid is not None:
        cfg["default_server_uuid"] = args.server_uuid.strip()
    if args.github_app_uuid is not None:
        cfg["github_app_uuid"] = args.github_app_uuid.strip()

    save_config(cfg)

    coolify_ok = False
    coolify_version = ""
    if cfg.get("coolify_token"):
        st, ver = coolify_req(cfg, "/api/v1/version")
        coolify_ok = st == 200
        coolify_version = str(ver) if coolify_ok else f"HTTP {st}"

    github_ok = False
    github_user = ""
    if cfg.get("github_token"):
        st, user = github_req(cfg, "/user")
        github_ok = st == 200 and isinstance(user, dict)
        github_user = str(user.get("login", "")) if github_ok else f"HTTP {st}"

    return {
        "ok": True,
        "config_path": str(CONFIG_PATH),
        "coolify_url": cfg["coolify_url"],
        "coolify_ok": coolify_ok,
        "coolify_version": coolify_version,
        "github_ok": github_ok,
        "github_user": github_user,
        "github_owner": cfg.get("github_owner") or github_user,
        "default_visibility": cfg.get("default_visibility", "public"),
    }


def cmd_up(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    project_dir = Path(args.dir).expanduser().resolve()
    if not project_dir.is_dir():
        raise FileNotFoundError(f"Project directory not found: {project_dir}")

    app_name = _slugify(args.name or project_dir.name)
    project_name = _slugify(args.project or app_name)
    branch = args.branch or "main"
    private = (args.private is True) or (args.public is not True and cfg.get("default_visibility") == "private")
    port = str(args.port or _detect_exposed_port(project_dir))

    created_files = _ensure_deploy_files(project_dir, port)
    owner, repo_url = _ensure_github_repo(cfg, app_name, private=private, description=f"{app_name} (BlackInk)")
    commit_sha = _git_push_project(
        project_dir,
        repo_url,
        branch=branch,
        commit_msg=args.message or f"chore: deploy {app_name}",
        github_token=cfg["github_token"],
    )

    state_path = project_dir / STATE_FILENAME
    state: dict[str, Any] = {}
    if state_path.is_file():
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except Exception:
            state = {}

    app_uuid = str(state.get("app_uuid") or "")
    project_uuid = str(state.get("project_uuid") or "")
    deployment_uuid = ""
    action = "redeployed"

    if app_uuid:
        chk_status, _ = coolify_req(cfg, f"/api/v1/applications/{app_uuid}")
        if chk_status != 200:
            app_uuid = ""

    if not app_uuid:
        existing = _find_existing_app(cfg, repo_url, app_name)
        if existing and existing.get("uuid"):
            app_uuid = str(existing["uuid"])
            deployment_uuid = _trigger_deploy(cfg, app_uuid, force=False)
        else:
            server_uuid = _resolve_server_uuid(cfg)
            project_uuid = _ensure_coolify_project(cfg, project_name)
            env_name = cfg.get("default_environment") or "production"

            if private:
                gh_app_uuid = cfg.get("github_app_uuid", "").strip()
                if not gh_app_uuid:
                    raise RuntimeError(
                        "Private repo deploy requires 'github_app_uuid' in ~/.config/ingine/deploy.json "
                        "(or pass --public to deploy a public repository)."
                    )
                endpoint = "/api/v1/applications/private-github-app"
                payload: dict[str, Any] = {
                    "project_uuid": project_uuid,
                    "server_uuid": server_uuid,
                    "environment_name": env_name,
                    "github_app_uuid": gh_app_uuid,
                    "git_repository": f"{owner}/{app_name}",
                    "git_branch": branch,
                    "build_pack": "dockerfile",
                    "ports_exposes": port,
                    "name": app_name,
                    "instant_deploy": True,
                }
            else:
                endpoint = "/api/v1/applications/public"
                payload = {
                    "project_uuid": project_uuid,
                    "server_uuid": server_uuid,
                    "environment_name": env_name,
                    "git_repository": repo_url,
                    "git_branch": branch,
                    "build_pack": "dockerfile",
                    "ports_exposes": port,
                    "name": app_name,
                    "instant_deploy": True,
                }
            if args.domain:
                payload["domains"] = args.domain

            c_status, created = coolify_req(cfg, endpoint, method="POST", payload=payload)
            if c_status not in (200, 201) or not isinstance(created, dict) or not created.get("uuid"):
                raise RuntimeError(f"Coolify {endpoint} failed (HTTP {c_status}): {created}")
            app_uuid = str(created["uuid"])
            action = "created"
    else:
        deployment_uuid = _trigger_deploy(cfg, app_uuid, force=False)

    if args.no_wait:
        a_code, a_data = coolify_req(cfg, f"/api/v1/applications/{app_uuid}")
        fqdn = str(a_data.get("fqdn") or "") if a_code == 200 and isinstance(a_data, dict) else ""
        status_str = str(a_data.get("status") or "deploying") if a_code == 200 and isinstance(a_data, dict) else "deploying"
    else:
        status_str, fqdn = _wait_for_app(cfg, app_uuid, deployment_uuid=deployment_uuid, timeout_sec=args.timeout)

    new_state = {
        "name": app_name,
        "project": project_name,
        "project_uuid": project_uuid,
        "app_uuid": app_uuid,
        "repo_url": repo_url,
        "branch": branch,
        "port": port,
        "fqdn": fqdn,
    }
    state_path.write_text(json.dumps(new_state, indent=2) + "\n", encoding="utf-8")

    return {
        "ok": True,
        "action": action,
        "name": app_name,
        "repo_url": repo_url,
        "commit": commit_sha,
        "project_uuid": project_uuid,
        "app_uuid": app_uuid,
        "fqdn": fqdn,
        "status": status_str,
        "created_files": created_files,
        "state_file": str(state_path),
    }


def cmd_update(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    project_dir = Path(args.dir).expanduser().resolve()
    state_path = project_dir / STATE_FILENAME
    if not state_path.is_file():
        raise RuntimeError(
            f"No {STATE_FILENAME} found in {project_dir}. Run 'blackink-deploy up' first to initialize the deploy."
        )
    state = json.loads(state_path.read_text(encoding="utf-8"))
    app_uuid = str(state.get("app_uuid") or "")
    repo_url = str(state.get("repo_url") or "")
    branch = str(state.get("branch") or "main")
    if not app_uuid or not repo_url:
        raise RuntimeError(f"Invalid {STATE_FILENAME}: missing app_uuid or repo_url")

    commit_sha = _git_push_project(
        project_dir,
        repo_url,
        branch=branch,
        commit_msg=args.message or "chore: update application",
        github_token=cfg["github_token"],
    )
    deployment_uuid = _trigger_deploy(cfg, app_uuid, force=bool(args.force))

    if args.no_wait:
        fqdn = str(state.get("fqdn") or "")
        status_str = "deploying"
    else:
        status_str, fqdn = _wait_for_app(cfg, app_uuid, deployment_uuid=deployment_uuid, timeout_sec=args.timeout)
        if fqdn and fqdn != state.get("fqdn"):
            state["fqdn"] = fqdn
            state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")

    return {
        "ok": True,
        "action": "updated",
        "repo_url": repo_url,
        "commit": commit_sha,
        "app_uuid": app_uuid,
        "deployment_uuid": deployment_uuid,
        "fqdn": fqdn,
        "status": status_str,
    }


def cmd_status(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    project_dir = Path(args.dir).expanduser().resolve()
    state_path = project_dir / STATE_FILENAME
    if not state_path.is_file():
        raise RuntimeError(f"No {STATE_FILENAME} found in {project_dir}.")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    app_uuid = str(state.get("app_uuid") or "")
    st, data = coolify_req(cfg, f"/api/v1/applications/{app_uuid}")
    if st != 200 or not isinstance(data, dict):
        raise RuntimeError(f"Failed to fetch Coolify application {app_uuid} (HTTP {st}): {data}")
    return {
        "ok": True,
        "name": data.get("name"),
        "app_uuid": app_uuid,
        "repo_url": state.get("repo_url"),
        "fqdn": data.get("fqdn") or state.get("fqdn"),
        "status": data.get("status"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(prog="blackink-deploy", description="One-command GitHub + Coolify deploy CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_cfg = sub.add_parser("configure", help="Save Coolify & GitHub credentials to ~/.config/ingine/deploy.json")
    p_cfg.add_argument("--coolify-url", help="Coolify base URL (e.g. http://127.0.0.1:8000)")
    p_cfg.add_argument("--coolify-token", help="Coolify API Bearer token")
    p_cfg.add_argument("--github-token", help="GitHub Personal Access Token (repo scope)")
    p_cfg.add_argument("--github-owner", help="GitHub username or organization")
    p_cfg.add_argument("--visibility", choices=["public", "private"], help="Default repo visibility")
    p_cfg.add_argument("--server-uuid", default=None, help="Optional default Coolify server UUID")
    p_cfg.add_argument("--github-app-uuid", default=None, help="Optional Coolify GitHub App UUID for private repos")

    p_up = sub.add_parser("up", help="Create GitHub repo, push code, create Coolify app and deploy")
    p_up.add_argument("--dir", default=".", help="Project directory (default: current directory)")
    p_up.add_argument("--name", help="Repo & app slug name (default: folder name)")
    p_up.add_argument("--project", help="Coolify project name (default: same as --name)")
    p_up.add_argument("--port", help="Exposed container port (default: auto-detected from Dockerfile or 80)")
    p_up.add_argument("--branch", default="main", help="Git branch (default: main)")
    p_up.add_argument("--domain", help="Optional custom domain URL (e.g. https://app.example.com)")
    p_up.add_argument("-m", "--message", help="Initial commit message")
    vis = p_up.add_mutually_exclusive_group()
    vis.add_argument("--public", action="store_true", help="Create public GitHub repo")
    vis.add_argument("--private", action="store_true", help="Create private GitHub repo (requires github_app_uuid)")
    p_up.add_argument("--no-wait", action="store_true", help="Return immediately without waiting for build completion")
    p_up.add_argument("--timeout", type=int, default=180, help="Wait timeout in seconds (default: 180)")

    p_upd = sub.add_parser("update", help="Commit, push to GitHub, and trigger Coolify redeploy")
    p_upd.add_argument("--dir", default=".", help="Project directory (default: current directory)")
    p_upd.add_argument("-m", "--message", default="chore: update application", help="Git commit message")
    p_upd.add_argument("--force", action="store_true", help="Force rebuild without Docker cache")
    p_upd.add_argument("--no-wait", action="store_true", help="Return immediately without waiting for build completion")
    p_upd.add_argument("--timeout", type=int, default=180, help="Wait timeout in seconds (default: 180)")

    p_st = sub.add_parser("status", help="Show Coolify deployment status and live URL")
    p_st.add_argument("--dir", default=".", help="Project directory (default: current directory)")

    args = parser.parse_args()
    handlers = {
        "configure": cmd_configure,
        "up": cmd_up,
        "update": cmd_update,
        "status": cmd_status,
    }
    res = handlers[args.command](args)
    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        raise SystemExit(1)
