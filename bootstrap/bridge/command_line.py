def reset_admin_password_in_db(db_path: str, new_password: str) -> dict[str, Any]:
    if not isinstance(new_password, str) or len(new_password) < 8 or len(new_password) > 256:
        raise ValueError("Password must be between 8 and 256 characters long.")
    if "\x00" in new_password:
        raise ValueError("Password cannot contain null bytes.")
    resolved = os.path.abspath(db_path)
    if not os.path.lexists(resolved) or os.path.islink(resolved) or not os.path.isfile(resolved):
        raise ValueError(f"Registry database not found at {resolved}.")

    conn = sqlite3.connect(resolved, timeout=5.0)
    try:
        conn.execute("PRAGMA busy_timeout = 5000;")
        setup_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'setup_state'"
        ).fetchone()
        claimed = False
        if setup_row and setup_row[0]:
            try:
                claimed = bool(json.loads(setup_row[0]).get("claimed"))
            except (json.JSONDecodeError, AttributeError):
                claimed = False
        if not claimed:
            raise ValueError(
                "This VPSAgent server has not been claimed yet. Complete first-time setup in your browser."
            )

        salt = os.urandom(16).hex()
        derived = hashlib.scrypt(
            new_password.encode("utf-8"),
            salt=salt.encode("utf-8"),
            n=16384,
            r=8,
            p=1,
            dklen=64,
        ).hex()
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        conn.execute(
            """
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('admin_passphrase', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (json.dumps({"salt": salt, "hash": derived}), now),
        )

        ver_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'session_version'"
        ).fetchone()
        cur_ver = 1
        if ver_row and ver_row[0]:
            try:
                parsed_ver = json.loads(ver_row[0]).get("version")
                if isinstance(parsed_ver, int) and parsed_ver >= 1:
                    cur_ver = parsed_ver
            except (json.JSONDecodeError, AttributeError):
                cur_ver = 1
        next_ver = max(1, cur_ver) + 1
        conn.execute(
            """
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('session_version', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (json.dumps({"version": next_ver}), now),
        )
        conn.execute(
            """
            INSERT INTO audit_events (id, actor, actor_token_id, action, target_slug, summary, risk_level, created_at)
            VALUES (?, 'system', NULL, 'auth.password_reset_cli', NULL, ?, 'high', ?)
            """,
            (
                f"aud_{os.urandom(8).hex()}",
                "Reset owner login password via server CLI and signed out all existing sessions",
                now,
            ),
        )
        conn.commit()
        return {"ok": True, "sessionVersion": next_ver}
    finally:
        conn.close()


def disable_2fa_in_db(db_path: str) -> dict[str, Any]:
    resolved = os.path.abspath(db_path)
    if not os.path.lexists(resolved) or os.path.islink(resolved) or not os.path.isfile(resolved):
        raise ValueError(f"Registry database not found at {resolved}.")

    conn = sqlite3.connect(resolved, timeout=5.0)
    try:
        conn.execute("PRAGMA busy_timeout = 5000;")
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        cur = conn.execute(
            "DELETE FROM system_settings WHERE key = 'owner_totp_v1'"
        )
        was_enabled = cur.rowcount > 0

        ver_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'session_version'"
        ).fetchone()
        cur_ver = 1
        if ver_row and ver_row[0]:
            try:
                parsed_ver = json.loads(ver_row[0]).get("version")
                if isinstance(parsed_ver, int) and parsed_ver >= 1:
                    cur_ver = parsed_ver
            except (json.JSONDecodeError, AttributeError):
                cur_ver = 1
        next_ver = max(1, cur_ver) + 1
        conn.execute(
            """
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('session_version', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (json.dumps({"version": next_ver}), now),
        )
        conn.execute(
            """
            INSERT INTO audit_events (id, actor, actor_token_id, action, target_slug, summary, risk_level, created_at)
            VALUES (?, 'system', NULL, 'auth.2fa_disabled_cli', NULL, ?, 'high', ?)
            """,
            (
                f"aud_{os.urandom(8).hex()}",
                "Disabled two-factor authentication via server CLI and signed out all existing sessions",
                now,
            ),
        )
        conn.commit()
        return {"ok": True, "wasEnabled": was_enabled, "sessionVersion": next_ver}
    finally:
        conn.close()


def set_host_admin_in_env(env_path: str, enabled: bool) -> dict[str, Any]:
    """
    CLI-only helper (never exposed over HTTP/Unix socket) that updates
    VPSAGENT_ENABLE_HOST_ADMIN in /var/lib/vpsagent/.env atomically with mode 0600.
    """
    resolved = os.path.abspath(env_path)
    if os.path.islink(resolved):
        raise ValueError(f"Refusing to modify symlinked env file: {resolved}")
    if not os.path.isfile(resolved):
        raise ValueError(f"VPSAgent env file not found at {resolved}.")

    with open(resolved, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()

    val = "true" if enabled else "false"
    updated = False
    out_lines: list[str] = []
    for line in lines:
        if line.startswith("VPSAGENT_ENABLE_HOST_ADMIN="):
            if not updated:
                out_lines.append(f"VPSAGENT_ENABLE_HOST_ADMIN={val}")
                updated = True
        else:
            out_lines.append(line)
    if not updated:
        out_lines.append(f"VPSAGENT_ENABLE_HOST_ADMIN={val}")

    parent = os.path.dirname(resolved)
    tmp_path = os.path.join(parent, f".env.tmp.{os.getpid()}.{os.urandom(4).hex()}")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write("\n".join(out_lines) + "\n")
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, resolved)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise
    return {"ok": True, "envPath": resolved, "hostAdminEnabled": enabled}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="VPSAgent Host Runtime Bridge")
    parser.add_argument(
        "--print-tailscale",
        action="store_true",
        help="Print this server's Tailscale state for the installer, then exit",
    )
    parser.add_argument(
        "--socket",
        default=os.environ.get(
            "VPSAGENT_RUNTIME_SOCKET", "/var/lib/vpsagent/run/runtime.sock"
        ),
        help="Unix domain socket path to bind.",
    )
    parser.add_argument(
        "--tcp",
        default="",
        help="Optional loopback host:port (e.g. 127.0.0.1:0) for local testing.",
    )
    parser.add_argument(
        "--apps-root",
        default=os.environ.get("VPSAGENT_APPS_ROOT", "/var/lib/vpsagent/apps"),
    )
    parser.add_argument(
        "--caddy-apps-dir",
        default=os.environ.get(
            "VPSAGENT_CADDY_APPS_DIR", "/var/lib/vpsagent/caddy/apps.d"
        ),
    )
    parser.add_argument(
        "--caddy-core-dir",
        default=os.environ.get("VPSAGENT_CADDY_CORE_DIR", ""),
    )
    parser.add_argument(
        "--caddy-container",
        default=os.environ.get("VPSAGENT_CADDY_CONTAINER", "vpsagent-caddy"),
    )
    parser.add_argument(
        "--docker-bin",
        default=os.environ.get("VPSAGENT_DOCKER_BIN", "docker"),
    )
    parser.add_argument(
        "--git-bin",
        default=os.environ.get("VPSAGENT_GIT_BIN", "git"),
    )
    parser.add_argument(
        "--systemctl-bin",
        default=os.environ.get("VPSAGENT_SYSTEMCTL_BIN", "systemctl"),
    )
    parser.add_argument(
        "--tailscale-bin",
        default=os.environ.get("VPSAGENT_TAILSCALE_BIN", "tailscale"),
    )
    parser.add_argument(
        "--tailscale-target-url",
        default=os.environ.get(
            "VPSAGENT_TAILSCALE_TARGET_URL", DEFAULT_TAILSCALE_TARGET_URL
        ),
    )
    parser.add_argument(
        "--vpsagent-root",
        default=os.environ.get("VPSAGENT_ROOT", ""),
    )
    parser.add_argument(
        "--repo-dir",
        default=None,
    )
    parser.add_argument(
        "--release-repo",
        default=None,
    )
    parser.add_argument(
        "--release-api-base",
        default=None,
    )
    parser.add_argument(
        "--check-update",
        action="store_true",
        help="Check GitHub Releases / Git repository for a newer VPSAgent version and exit.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print JSON output when used with --check-update.",
    )
    parser.add_argument(
        "--reset-password",
        action="store_true",
        help="Reset the owner dashboard password in SQLite and sign out all existing sessions.",
    )
    parser.add_argument(
        "--disable-2fa",
        action="store_true",
        help="Disable two-factor authentication (2FA) in SQLite and sign out all existing sessions.",
    )
    parser.add_argument(
        "--db-path",
        default="",
        help="Path to registry.db for --reset-password (defaults to <vpsagent-root>/data/registry.db).",
    )
    parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read the new password from stdin when running --reset-password.",
    )
    parser.add_argument(
        "--set-host-admin",
        choices=("on", "off"),
        default=None,
        help="CLI-only: set VPSAGENT_ENABLE_HOST_ADMIN in <vpsagent-root>/.env to true (on) or false (off) and exit.",
    )
    parser.add_argument(
        "--env-file",
        default="",
        help="Path to .env for --set-host-admin (defaults to <vpsagent-root>/.env).",
    )
    parser.add_argument(
        "--runtime-token",
        default=os.environ.get("VPSAGENT_RUNTIME_TOKEN", ""),
    )
    parser.add_argument(
        "--allow-unauthenticated",
        action="store_true",
        help="Allow starting without VPSAGENT_RUNTIME_TOKEN (tests only).",
    )
    parser.add_argument(
        "--enable-host-admin",
        action=argparse.BooleanOptionalAction,
        default=parse_bool_env(os.environ.get("VPSAGENT_ENABLE_HOST_ADMIN")),
        help="Allow host-level administration endpoints (run_host_command, write_file, delete_file, manage_service mutations, docker_cleanup, restart_vps, shutdown_vps). Off by default.",
    )
    parser.add_argument(
        "--status-deadline",
        type=float,
        default=float(
            os.environ.get("VPSAGENT_STATUS_DEADLINE_S", DEFAULT_STATUS_DEADLINE_S)
        ),
        help="Overall deadline in seconds for batch /v1/apps/statuses queries.",
    )
    parser.add_argument(
        "--health-interval",
        type=float,
        default=float(
            os.environ.get("VPSAGENT_HEALTH_INTERVAL_S", DEFAULT_HEALTH_INTERVAL_S)
        ),
        help="Interval in seconds for host-side recurring HTTP health probes.",
    )
    return parser.parse_args(argv)


def explain_wrong_chip(message: str, output: str | None = None) -> str:
    """Puts a plain explanation before `message` when Docker says the app is for another chip."""
    if not WRONG_CHIP_RE.search(message if output is None else output):
        return message
    chip = {"aarch64": "an ARM", "arm64": "an ARM", "x86_64": "an Intel/AMD"}.get(
        platform.machine().lower(), "a different"
    )
    return (
        f"This app does not seem to have a version for this server, which has {chip} chip. "
        "Look for an image that supports it, or run the app on a server with the other kind of chip. "
        f"Details: {message}"
    )


TEMP_FOLDER_NAME = ".bridge-tmp"


def keep_temp_files_on_disk(root_dir: str, mounts_path: str = "/proc/self/mounts") -> None:
    """
    Some systems (Debian 13, Ubuntu 26.04) keep /tmp in memory. App builds and backups put
    hundreds of MB there, more than a small server has, so they use a private folder on the
    disk instead. A restart does not empty that one: see remove_abandoned_temp_files.
    An owner's own TMPDIR is left alone.
    """
    if os.environ.get("TMPDIR"):
        return
    kind = ""
    try:
        with open(mounts_path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                fields = line.split()
                if len(fields) >= 3 and fields[1] == "/tmp":
                    kind = fields[2]  # The last one listed is on top.
    except OSError:
        return
    if kind != "tmpfs":
        return
    folder = os.path.join(root_dir, TEMP_FOLDER_NAME)
    try:
        os.makedirs(folder, mode=0o700, exist_ok=True)
        if os.path.islink(folder):
            return
        os.chmod(folder, 0o700)
    except OSError:
        return
    os.environ["TMPDIR"] = folder
    tempfile.tempdir = None


def remove_abandoned_temp_files(root_dir: str, owners_folder: str = "") -> None:
    """
    Copies of settings and backups can stay behind when the server stops in the middle of a job.
    Only call this while the bridge starts: its jobs never outlive it, so nothing is in use then.
    A folder that the owner chose (their own TMPDIR) can hold other things and is never emptied.
    """
    folder = os.path.join(root_dir, TEMP_FOLDER_NAME)
    if os.path.islink(folder) or not os.path.isdir(folder):
        return
    if owners_folder and os.path.realpath(owners_folder) == os.path.realpath(folder):
        return
    try:
        entries = list(os.scandir(folder))
    except OSError as exc:
        sys.stderr.write(f"[vpsagent-runtime] Could not look for old temporary files: {exc}\n")
        return
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path)
            else:
                os.unlink(entry.path)
        except OSError as exc:
            sys.stderr.write(f"[vpsagent-runtime] Could not remove an old temporary file: {exc}\n")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.print_tailscale:
        return print_tailscale_info()
    owners_temp_folder = os.environ.get("TMPDIR", "")
    keep_temp_files_on_disk(
        args.vpsagent_root
        or os.environ.get("VPSAGENT_ROOT", "").strip()
        or (
            os.path.dirname(os.path.abspath(args.apps_root))
            if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
            else "/var/lib/vpsagent"
        )
    )
    if args.set_host_admin is not None:
        root_dir = (
            args.vpsagent_root
            or os.environ.get("VPSAGENT_ROOT", "").strip()
            or (
                os.path.dirname(os.path.abspath(args.apps_root))
                if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
                else "/var/lib/vpsagent"
            )
        )
        env_path = args.env_file.strip() or os.path.join(root_dir, ".env")
        enabled = args.set_host_admin == "on"
        try:
            set_host_admin_in_env(env_path, enabled)
        except (ValueError, OSError) as exc:
            sys.stderr.write(f"Failed to update host administration setting: {exc}\n")
            return 1
        state_word = "ENABLED" if enabled else "DISABLED"
        sys.stdout.write(
            f"Host administration set to {state_word} in {env_path}. "
            "Run `sudo systemctl restart vpsagent-runtime` to apply.\n"
        )
        return 0

    if args.reset_password:
        root_dir = (
            args.vpsagent_root
            or os.environ.get("VPSAGENT_ROOT", "").strip()
            or (
                os.path.dirname(os.path.abspath(args.apps_root))
                if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
                else "/var/lib/vpsagent"
            )
        )
        db_path = (
            args.db_path.strip()
            or os.environ.get("VPSAGENT_DB_PATH", "").strip()
            or os.path.join(root_dir, "data", "registry.db")
        )
        if args.password_stdin:
            raw_line = sys.stdin.readline()
            new_pw = raw_line.rstrip("\r\n")
        else:
            pw1 = getpass.getpass("New VPSAgent dashboard password (min 8 chars): ")
            pw2 = getpass.getpass("Confirm new password: ")
            if pw1 != pw2:
                sys.stderr.write("Error: passwords did not match.\n")
                return 1
            new_pw = pw1
        try:
            res = reset_admin_password_in_db(db_path, new_pw)
        except (ValueError, sqlite3.Error) as exc:
            sys.stderr.write(f"Password reset failed: {exc}\n")
            return 1
        sys.stdout.write(
            f"Dashboard password updated and all existing sessions signed out (session v{res['sessionVersion']}).\n"
        )
        return 0

    if args.disable_2fa:
        root_dir = (
            args.vpsagent_root
            or os.environ.get("VPSAGENT_ROOT", "").strip()
            or (
                os.path.dirname(os.path.abspath(args.apps_root))
                if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
                else "/var/lib/vpsagent"
            )
        )
        db_path = (
            args.db_path.strip()
            or os.environ.get("VPSAGENT_DB_PATH", "").strip()
            or os.path.join(root_dir, "data", "registry.db")
        )
        try:
            res = disable_2fa_in_db(db_path)
        except (ValueError, sqlite3.Error) as exc:
            sys.stderr.write(f"Failed to disable 2FA: {exc}\n")
            return 1
        sys.stdout.write(
            f"Two-factor authentication disabled and all existing sessions signed out (session v{res['sessionVersion']}).\n"
        )
        return 0

    if args.check_update:
        service = RuntimeService(
            apps_root=args.apps_root,
            caddy_apps_dir=args.caddy_apps_dir,
            caddy_core_dir=args.caddy_core_dir or None,
            caddy_container=args.caddy_container,
            docker_bin=args.docker_bin,
            git_bin=args.git_bin,
            systemctl_bin=args.systemctl_bin,
            vpsagent_root=args.vpsagent_root or None,
            repo_dir=args.repo_dir or None,
            release_repo=args.release_repo or None,
            release_api_base=args.release_api_base or None,
            allow_unauthenticated=True,
            status_deadline_s=args.status_deadline,
            health_interval_s=args.health_interval,
        )
        try:
            status = service.core_update_status(check_remote=True)
        except BridgeRequestError as exc:
            if args.json:
                sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
            else:
                sys.stderr.write(f"Update check failed: {exc}\n")
            return 1
        if args.json:
            sys.stdout.write(json.dumps(status, indent=2) + "\n")
        else:
            installed = status.get("currentVersion") or "unknown"
            latest = status.get("latestReleaseTag") or status.get("latestVersion") or "none"
            sys.stdout.write(f"Installed version: {installed}\n")
            sys.stdout.write(f"Latest release:    {latest} ({status.get('releaseStatus')})\n")
            sys.stdout.write(f"Update source:     {status.get('updateSource')}\n")
            sys.stdout.write(f"Checksum status:   {status.get('checksumStatus')}\n")
            sys.stdout.write(f"Status:            {status.get('message') or 'Ready'}\n")
            if status.get("releaseNote"):
                sys.stdout.write(f"Note:              {status['releaseNote']}\n")
        return 0

    token = (args.runtime_token or "").strip()
    if not args.allow_unauthenticated and (
        not token or token.startswith("replace-with-") or len(token) < 16
    ):
        sys.stderr.write(
            "Fatal: VPSAGENT_RUNTIME_TOKEN must be a non-placeholder secret of at least 16 chars.\n"
        )
        return 1

    service = RuntimeService(
        apps_root=args.apps_root,
        caddy_apps_dir=args.caddy_apps_dir,
        caddy_core_dir=args.caddy_core_dir or None,
        caddy_container=args.caddy_container,
        docker_bin=args.docker_bin,
        git_bin=args.git_bin,
        systemctl_bin=args.systemctl_bin,
        tailscale_bin=args.tailscale_bin,
        tailscale_target_url=args.tailscale_target_url,
        vpsagent_root=args.vpsagent_root or None,
        repo_dir=args.repo_dir or None,
        release_repo=args.release_repo or None,
        release_api_base=args.release_api_base or None,
        runtime_token=token or None,
        allow_unauthenticated=bool(args.allow_unauthenticated),
        enable_host_admin=bool(args.enable_host_admin),
        status_deadline_s=args.status_deadline,
        health_interval_s=args.health_interval,
    )
    if (
        service.repo_dir
        and os.path.isdir(service.repo_dir)
        and os.path.isdir(service.vpsagent_root)
        and not os.path.lexists(_active_source_path(service.vpsagent_root))
    ):
        try:
            _write_active_source_file(
                service.vpsagent_root,
                service.repo_dir,
                release_repo=service.release_repo,
            )
        except OSError:
            pass
    handler_cls = make_handler(service)

    server: socketserver.BaseServer
    if args.tcp:
        host, _, raw_port = args.tcp.rpartition(":")
        if host not in ("127.0.0.1", "localhost", "::1"):
            sys.stderr.write("Fatal: --tcp may only bind to loopback addresses.\n")
            return 1
        port = int(raw_port)
        server = ThreadingTcpHttpServer((host, port), handler_cls)
        actual_host, actual_port = server.server_address[:2]
        sys.stdout.write(f"LISTENING http://{actual_host}:{actual_port}\n")
        sys.stdout.flush()
    else:
        if not hasattr(socketserver, "UnixStreamServer"):
            sys.stderr.write(
                "Fatal: UnixStreamServer is not supported on this platform; pass --tcp 127.0.0.1:0 for tests.\n"
            )
            return 1
        prepare_unix_socket(args.socket)
        old_umask = os.umask(0o117)
        try:
            server = ThreadingUnixHttpServer(args.socket, handler_cls)
        finally:
            os.umask(old_umask)
        os.chmod(args.socket, 0o660)
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            os.chown(args.socket, 0, 1000)
        sys.stdout.write(f"LISTENING unix://{args.socket}\n")
        sys.stdout.flush()

    def _shutdown(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    remove_abandoned_temp_files(service.vpsagent_root, owners_temp_folder)
    service.reconcile_app_passwords()
    service.big_backups.recover()
    service.start_health_monitor()
    try:
        server.serve_forever()
    finally:
        service.close()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
