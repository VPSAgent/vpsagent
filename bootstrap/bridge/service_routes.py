class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def _validate_and_reload_caddy(self) -> None:
        self._run_docker(
            [
                "exec",
                self.caddy_container,
                "sh",
                "-c",
                "caddy validate --config /etc/caddy/Caddyfile && caddy reload --config /etc/caddy/Caddyfile",
            ],
            timeout=20,
        )

    def _resolve_caddy_route_path(self, slug: str) -> str:
        real_caddy_dir = ensure_real_directory(self.caddy_apps_dir, "caddyAppsDir")
        route_path = os.path.join(real_caddy_dir, f"{slug}.caddy")
        if os.path.islink(route_path):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: Caddy route for "{slug}" cannot be a symlink.',
            )
        if os.path.lexists(route_path) and os.path.realpath(
            route_path
        ) != os.path.join(real_caddy_dir, f"{slug}.caddy"):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: Caddy route for "{slug}" escapes directory.',
            )
        return route_path

    def _find_domain_owner(
        self, real_caddy_dir: str, domain: str, exclude_slug: str
    ) -> str | None:
        for entry in os.listdir(real_caddy_dir):
            if not entry.endswith(".caddy"):
                continue
            other_slug = entry[:-6]
            if other_slug == exclude_slug:
                continue
            full_path = os.path.join(real_caddy_dir, entry)
            if os.path.islink(full_path) or not os.path.isfile(full_path):
                continue
            try:
                with open(full_path, "r", encoding="utf-8") as fh:
                    if domain in _extract_domains_from_caddy_text(fh.read()):
                        return other_slug
            except OSError:
                continue
        return None

    def _resolve_core_caddy_path(self) -> str:
        os.makedirs(self.caddy_core_dir, mode=0o755, exist_ok=True)
        real_core_dir = ensure_real_directory(self.caddy_core_dir, "caddyCoreDir")
        route_path = os.path.join(real_core_dir, "dashboard.caddy")
        if os.path.islink(route_path):
            raise BridgeRequestError(
                400,
                "Security boundary violation: core Caddy route cannot be a symlink.",
            )
        return route_path

    def route_core_domain(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Applies the dashboard/MCP domain directly to Caddy's core.d/dashboard.caddy,
        validates & reloads Caddy, and atomically restores the prior working config
        if validation or reload fails.
        """
        raw_domain = payload.get("domain")
        domain = None if raw_domain is None else validate_domain(raw_domain)
        acme_email = validate_email(payload.get("acmeEmail"))

        with self._caddy_lock:
            if domain is not None and os.path.isdir(self.caddy_apps_dir):
                real_apps_dir = ensure_real_directory(
                    self.caddy_apps_dir, "caddyAppsDir"
                )
                owner = self._find_domain_owner(real_apps_dir, domain, "__core__")
                if owner is not None:
                    raise BridgeRequestError(
                        409,
                        f'Domain "{domain}" is already routed to app "{owner}".',
                    )

            route_path = self._resolve_core_caddy_path()
            previous_content: str | None = None
            if os.path.exists(route_path):
                with open(route_path, "r", encoding="utf-8") as fh:
                    previous_content = fh.read()

            if domain is not None:
                tls_line = f"\ttls {acme_email}\n" if acme_email else ""
                route_body = (
                    "# Managed by VPSAgent Host Runtime Bridge (Core Dashboard & MCP)\n"
                    f"{domain} {{\n"
                    f"{tls_line}"
                    "\tencode zstd gzip\n"
                    "\trequest_body {\n"
                    "\t\tmax_size 2MB\n"
                    "\t}\n"
                    "\thandle /mcp {\n"
                    "\t\treverse_proxy vpsagent-core:3001 {\n"
                    "\t\t\tflush_interval -1\n"
                    "\t\t}\n"
                    "\t}\n"
                    "\thandle {\n"
                    "\t\treverse_proxy vpsagent-core:3001\n"
                    "\t}\n"
                    "}\n"
                )
            else:
                route_body = (
                    "# Managed by VPSAgent Host Runtime Bridge (Local-only fallback)\n"
                    "127.0.0.1:80, localhost:80 {\n"
                    "\tencode zstd gzip\n"
                    "\trequest_body {\n"
                    "\t\tmax_size 2MB\n"
                    "\t}\n"
                    "\thandle /mcp {\n"
                    "\t\treverse_proxy vpsagent-core:3001 {\n"
                    "\t\t\tflush_interval -1\n"
                    "\t\t}\n"
                    "\t}\n"
                    "\thandle {\n"
                    "\t\treverse_proxy vpsagent-core:3001\n"
                    "\t}\n"
                    "}\n"
                )

            try:
                with open(route_path, "w", encoding="utf-8") as fh:
                    fh.write(route_body)
                os.chmod(route_path, 0o644)
                self._validate_and_reload_caddy()
            except Exception as exc:
                if previous_content is not None:
                    with open(route_path, "w", encoding="utf-8") as fh:
                        fh.write(previous_content)
                    os.chmod(route_path, 0o644)
                elif os.path.exists(route_path):
                    os.unlink(route_path)
                if isinstance(exc, BridgeRequestError):
                    raise BridgeRequestError(
                        422, f"Caddy HTTPS domain update failed: {exc}"
                    ) from exc
                raise BridgeRequestError(
                    500, f"Failed updating core Caddy domain: {exc}"
                ) from exc

            if domain is None:
                return {
                    "ok": True,
                    "domain": None,
                    "acmeEmail": None,
                    "httpsActive": False,
                    "tlsStatus": "inactive",
                    "tlsError": None,
                }

            https_active, tls_status, tls_error, *_ = self.tls_checker(domain, 4.0)
            return {
                "ok": True,
                "domain": domain,
                "acmeEmail": acme_email,
                "httpsActive": https_active,
                "tlsStatus": tls_status,
                "tlsError": tls_error,
            }

    def check_core_tls(self, payload: dict[str, Any]) -> dict[str, Any]:
        domain = validate_domain(payload.get("domain"))
        https_active, tls_status, tls_error, *validity = self.tls_checker(domain, 4.0)
        return {
            "domain": domain,
            "httpsActive": https_active,
            "tlsStatus": tls_status,
            "tlsError": tls_error,
            **(validity[0] if validity else {}),
        }

    def route_caddy(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        raw_domain = payload.get("domain")
        domain = None if raw_domain is None else validate_domain(raw_domain)
        extra_domains = validate_extra_domains(payload.get("extraDomains"), domain)
        internal_port = validate_port(payload.get("internalPort"))
        network_name = f"vpsagent-{slug}_app_net"

        with self._lock_for(slug):
            with self._caddy_lock:
                route_path = self._resolve_caddy_route_path(slug)
                real_caddy_dir = os.path.dirname(route_path)
                previous_content: str | None = None
                if os.path.exists(route_path):
                    with open(route_path, "r", encoding="utf-8") as fh:
                        previous_content = fh.read()

                if domain is None:
                    if os.path.exists(route_path):
                        os.unlink(route_path)
                        try:
                            self._validate_and_reload_caddy()
                        except Exception:
                            if previous_content is not None:
                                with open(route_path, "w", encoding="utf-8") as fh:
                                    fh.write(previous_content)
                                os.chmod(route_path, 0o644)
                            raise
                    self._run_docker(
                        ["network", "disconnect", network_name, self.caddy_container],
                        timeout=15,
                        check=False,
                    )
                    return {
                        "ok": True,
                        "slug": slug,
                        "domain": None,
                        "extraDomains": [],
                        "routed": False,
                        "wakesOnVisit": False,
                        "passwordProtected": self._read_app_password(slug) is not None,
                    }

                password = self._read_app_password(slug)
                if password is None and payload.get("requirePassword") is True:
                    raise BridgeRequestError(
                        409,
                        f'The password of "{slug}" is no longer on this server, so its address stays off. Turn the password on again on the app\'s Address page.',
                    )

                for wanted in [domain, *(extra["domain"] for extra in extra_domains)]:
                    owner = self._find_domain_owner(real_caddy_dir, wanted, slug)
                    if owner is not None:
                        raise BridgeRequestError(
                            409,
                            f'Domain "{wanted}" is already routed to app "{owner}".',
                        )

                connected_here = False
                connect_proc = self._run_docker(
                    ["network", "connect", network_name, self.caddy_container],
                    timeout=15,
                    check=False,
                )
                if connect_proc.returncode == 0:
                    connected_here = True
                else:
                    err_text = (
                        connect_proc.stderr or connect_proc.stdout or ""
                    ).lower()
                    if "not found" in err_text or "no such network" in err_text:
                        raise BridgeRequestError(
                            409,
                            f'App "{slug}" is not running yet (network "{network_name}" not found). Start the app before binding a public domain.',
                        )
                    if (
                        "already exists" not in err_text
                        and "already connected" not in err_text
                    ):
                        raise BridgeRequestError(
                            502,
                            redact_secrets(
                                (
                                    connect_proc.stderr
                                    or connect_proc.stdout
                                    or "Failed to attach Caddy network."
                                ).strip()
                            ),
                        )

                wakes_on_visit = payload.get("wakeOnVisit") is True
                previous_route = _parse_app_route(slug, previous_content or "")
                route_body = _render_app_route(
                    slug,
                    domain,
                    extra_domains,
                    internal_port,
                    password,
                    previous_route["checkToken"] if previous_route else None,
                    wakes_on_visit,
                )

                try:
                    with open(route_path, "w", encoding="utf-8") as fh:
                        fh.write(route_body)
                    os.chmod(route_path, 0o644)
                    self._validate_and_reload_caddy()
                except Exception as exc:
                    if previous_content is not None:
                        with open(route_path, "w", encoding="utf-8") as fh:
                            fh.write(previous_content)
                        os.chmod(route_path, 0o644)
                    elif os.path.exists(route_path):
                        os.unlink(route_path)
                    if connected_here:
                        self._run_docker(
                            [
                                "network",
                                "disconnect",
                                network_name,
                                self.caddy_container,
                            ],
                            timeout=15,
                            check=False,
                        )
                    if isinstance(exc, BridgeRequestError):
                        raise BridgeRequestError(
                            422, f"Caddy route validation failed: {exc}"
                        ) from exc
                    raise BridgeRequestError(
                        500, f"Failed writing Caddy route: {exc}"
                    ) from exc

                return {
                    "ok": True,
                    "slug": slug,
                    "domain": domain,
                    "extraDomains": extra_domains,
                    "routed": True,
                    "wakesOnVisit": wakes_on_visit,
                    "passwordProtected": password is not None,
                    "passwordUser": password["user"] if password else None,
                }

    def app_visits(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        For apps that may sleep: when the newest visit that worked ended (seconds since 1970,
        None if there is no note of one), how many requests or live connections are open, and
        whether the app's route really wakes it. If not, it must not fall asleep.

        Notes are limited in size, so failed requests can push out a visit. `notesSince` tells
        how far back they reach when they hold no visit; None means nothing was pushed out.
        An app that should have notes but whose notes cannot be read is left out.
        """
        raw_slugs = payload.get("slugs")
        if not isinstance(raw_slugs, list) or not 1 <= len(raw_slugs) <= MAX_STATUS_SLUGS:
            raise BridgeRequestError(400, f"Field 'slugs' must hold 1 to {MAX_STATUS_SLUGS} app slugs.")
        slugs = list(dict.fromkeys(validate_slug(item) for item in raw_slugs))
        proc = self._run_docker(
            ["exec", self.caddy_container, "sh", "-c", _READ_VISITS_SCRIPT, "visits", *slugs],
            timeout=20,
        )
        notes, _, upstreams_text = proc.stdout.partition("\n==\n")
        visits: dict[str, dict[str, Any]] = {
            slug: {
                "lastVisitAt": None,
                "notesSince": None,
                "openRequests": 0,
                "wakesOnVisit": self._route_wakes(slug),
            }
            for slug in slugs
        }
        unknown: set[str] = set()
        try:
            for line in notes.splitlines():
                slug, _, note = line.partition(" ")
                if slug not in visits or not note:
                    continue
                if note == "?":
                    unknown.add(slug)
                elif note.startswith("<"):
                    visits[slug]["notesSince"] = float(json.loads(note[1:])["ts"])
                else:
                    visits[slug]["lastVisitAt"] = float(json.loads(note)["ts"])
            for upstream in json.loads(upstreams_text):
                name = str(upstream["address"]).rpartition(":")[0]
                slug = name.removeprefix("vpsagent-app-")
                if slug != name and slug in visits:
                    visits[slug]["openRequests"] += int(upstream["num_requests"])
        except (ValueError, KeyError, TypeError) as exc:
            # "Not known" must never look like "nobody is there".
            raise BridgeRequestError(502, "Caddy's answer about visits could not be read.") from exc
        # Without a route that wakes there are no notes. That app is reported, to be repaired.
        return {
            "visits": {
                slug: seen
                for slug, seen in visits.items()
                if slug not in unknown or not seen["wakesOnVisit"]
            }
        }

    def _route_wakes(self, slug: str) -> bool:
        try:
            with open(self._resolve_caddy_route_path(slug), "r", encoding="utf-8") as fh:
                route = _parse_app_route(slug, fh.read())
        except (OSError, UnicodeDecodeError):
            return False
        return bool(route and route["wakesOnVisit"])

    def _app_password_path(self, slug: str) -> str:
        return os.path.join(self.app_passwords_dir, f"{validate_slug(slug)}.json")

    def _read_app_password(self, slug: str) -> dict[str, str] | None:
        """
        User name and password hash of an app, or None without a password. An unreadable
        file stops the caller: it must never count as "no password".
        """
        path = self._app_password_path(slug)
        if not os.path.lexists(path):
            return None
        text = _read_regular_file_nofollow(path, 4096, f'Password file of "{slug}"')
        try:
            saved = json.loads(text)
            user, hashed = saved["user"], saved["hash"]
            if APP_PASSWORD_USER_PATTERN.match(user) and BCRYPT_HASH_RE.fullmatch(hashed):
                return {"user": user, "hash": hashed}
        except (ValueError, KeyError, TypeError):
            pass
        raise BridgeRequestError(
            409,
            f'The saved password of "{slug}" is damaged. Set a new one on the app\'s Address page.',
        )

    def _write_app_password(self, slug: str, record: dict[str, str] | None) -> None:
        path = self._app_password_path(slug)
        if record is None:
            if os.path.lexists(path):
                os.unlink(path)
            return
        os.makedirs(self.app_passwords_dir, mode=0o700, exist_ok=True)
        ensure_real_directory(self.app_passwords_dir, "app passwords")
        self._replace_file(path, json.dumps(record), 0o600)

    @staticmethod
    def _replace_file(path: str, text: str, mode: int) -> None:
        """Swaps the whole file at once, so a full disk never leaves half of one."""
        tmp_path = f"{path}.{secrets.token_hex(6)}.tmp"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.chmod(tmp_path, mode)
            os.replace(tmp_path, path)
        except BaseException:
            os.unlink(tmp_path)
            raise

    def _hash_app_password(self, password: str) -> str:
        """Hashes with Caddy's own command. The password goes in through stdin only."""
        base = [self.docker_bin, "exec", "-i", self.caddy_container, "caddy", "hash-password"]
        proc = None
        # Older Caddy versions always use bcrypt and do not know these options.
        for options in (
            ["--algorithm", "bcrypt", "--bcrypt-cost", str(APP_PASSWORD_BCRYPT_COST)],
            [],
        ):
            proc = self._run_cmd(
                [*base, *options],
                label="Docker",
                timeout=30,
                check=False,
                stdin_text=f"{password}\n",
            )
            if proc.returncode == 0 or "unknown flag" not in (proc.stderr or ""):
                break
        hashed = (proc.stdout or "").strip() if proc and proc.returncode == 0 else ""
        if not BCRYPT_HASH_RE.fullmatch(hashed):
            raise BridgeRequestError(
                502, "Caddy, the web server of VPSAgent, could not prepare the password. Is it running?"
            )
        return hashed

    def _rewrite_app_routes(self, passwords: dict[str, dict[str, str] | None]) -> None:
        """
        Gives each app this password (None for none) and writes its route again, all or
        nothing. The caller holds `_caddy_lock`.
        """
        old_routes: dict[str, str] = {}
        new_routes: dict[str, str] = {}
        old_files: dict[str, str | None] = {}
        for slug, record in passwords.items():
            path = self._app_password_path(slug)
            old_files[slug] = (
                _read_regular_file_nofollow(path, 4096, f'Password file of "{slug}"')
                if os.path.lexists(path)
                else None
            )
            route_path = self._resolve_caddy_route_path(slug)
            if not os.path.exists(route_path):
                continue
            old_routes[slug] = _read_regular_file_nofollow(
                route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
            )
            route = _parse_app_route(slug, old_routes[slug])
            if route is None:
                raise BridgeRequestError(
                    409, f'The address of "{slug}" was changed by hand. Save it again on its Address page first.'
                )
            new_routes[slug] = _render_app_route(
                slug,
                route["domain"],
                route["extraDomains"],
                route["internalPort"],
                record,
                route["checkToken"],
                route["wakesOnVisit"],
            )

        def write_routes(routes: dict[str, str]) -> None:
            for name, text in routes.items():
                self._replace_file(self._resolve_caddy_route_path(name), text, 0o644)

        try:
            # Clear sync flag before modifying routes so a timed-out reload or interrupted
            # rollback never reports an unsynced route as protected.
            if new_routes:
                self._caddy_passwords_synced = False
            # A password is saved before the route uses it and deleted after, so that a crash
            # in between can only leave an app closed.
            for slug, record in passwords.items():
                if record is not None:
                    self._write_app_password(slug, record)
            write_routes(new_routes)
            if new_routes:
                self._validate_and_reload_caddy()
            for slug, record in passwords.items():
                if record is None:
                    self._write_app_password(slug, None)
            if new_routes:
                self._caddy_passwords_synced = True
        except Exception as exc:
            self._caddy_passwords_synced = False
            rolled_back = True
            try:
                write_routes(old_routes)
                for slug, text in old_files.items():
                    if text is None:
                        self._write_app_password(slug, None)
                    else:
                        os.makedirs(self.app_passwords_dir, mode=0o700, exist_ok=True)
                        ensure_real_directory(self.app_passwords_dir, "app passwords")
                        self._replace_file(self._app_password_path(slug), text, 0o600)
            except Exception:
                rolled_back = False
            if old_routes and rolled_back:
                try:
                    # After a time limit Caddy may already use the new files.
                    self._validate_and_reload_caddy()
                    self._caddy_passwords_synced = True
                except Exception:
                    rolled_back = False
                    self._caddy_passwords_synced = False
            if not rolled_back:
                had_password = any(v is not None for v in old_files.values())
                if had_password:
                    raise BridgeRequestError(
                        422,
                        "Caddy did not accept the change, and restoring the previous password protection "
                        "could not be confirmed — visitors may currently have access. Open the app's "
                        f"Address page and save the password again: {exc}",
                    ) from exc
                raise BridgeRequestError(
                    422, f"Caddy did not accept the change, so the password was not turned on: {exc}"
                ) from exc
            raise BridgeRequestError(
                422, f"Caddy did not accept the change, so nothing was changed: {exc}"
            ) from exc

    def route_protected_app(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        `route_caddy` for an app that has a password. It has its own path so that an older
        bridge refuses the request instead of ignoring the password.
        """
        return self.route_caddy({**payload, "requirePassword": True})

    def _route_has_basic_auth(self, slug: str) -> bool | None:
        """None when no route file exists; True if the active Caddy route requires basic_auth."""
        route_path = self._resolve_caddy_route_path(slug)
        if not os.path.exists(route_path):
            return None
        try:
            text = _read_regular_file_nofollow(
                route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
            )
        except BridgeRequestError:
            return False
        return "\tbasic_auth {" in text or "\n\tbasic_auth " in text

    def reconcile_app_passwords(self) -> None:
        """On startup: re-apply saved app passwords and reload Caddy so live config matches disk."""
        with self._caddy_lock:
            if not os.path.isdir(self.app_passwords_dir):
                self._caddy_passwords_synced = True
                return
            to_fix: dict[str, dict[str, str]] = {}
            has_protected_route = False
            try:
                names = sorted(os.listdir(self.app_passwords_dir))
            except OSError:
                return
            for name in names:
                if not name.endswith(".json"):
                    continue
                slug = name[:-5]
                if not SLUG_PATTERN.match(slug):
                    continue
                try:
                    record = self._read_app_password(slug)
                    route_auth = self._route_has_basic_auth(slug)
                except BridgeRequestError as exc:
                    # One damaged app must never keep the whole bridge from starting.
                    sys.stderr.write(f"[vpsagent-runtime] Password check of {slug} skipped: {exc}\n")
                    continue
                if record is None:
                    continue
                if route_auth is False:
                    to_fix[slug] = record
                elif route_auth is True:
                    has_protected_route = True
            if to_fix:
                try:
                    self._rewrite_app_routes(to_fix)
                except BridgeRequestError as exc:
                    self._caddy_passwords_synced = False
                    sys.stderr.write(f"[vpsagent-runtime] Password reconciliation failed: {exc}\n")
            elif has_protected_route:
                try:
                    self._validate_and_reload_caddy()
                    self._caddy_passwords_synced = True
                except BridgeRequestError as exc:
                    self._caddy_passwords_synced = False
                    sys.stderr.write(f"[vpsagent-runtime] Password reconciliation reload failed: {exc}\n")
            else:
                self._caddy_passwords_synced = True

    def app_password(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Reads (`action` "status"), sets ("set"), copies ("copy", from `copyFrom`) or removes
        ("remove") the password of an app. `alsoSlugs` are its previews, which always have
        the same one. The answer never contains the hash.
        """
        slug = validate_slug(payload.get("slug"))
        action = payload.get("action")
        also = payload.get("alsoSlugs", [])
        if not isinstance(also, list) or len(also) > MAX_STATUS_SLUGS:
            raise BridgeRequestError(400, "Field 'alsoSlugs' must be a short list.")
        slugs = list(dict.fromkeys([slug, *(validate_slug(item) for item in also)]))

        record: dict[str, str] | None = None
        if action == "set":
            user = payload.get("user")
            password = payload.get("password")
            if not isinstance(user, str) or not APP_PASSWORD_USER_PATTERN.match(user):
                raise BridgeRequestError(400, "The user name has characters that are not allowed.")
            if not isinstance(password, str) or not APP_PASSWORD_PATTERN.match(password):
                raise BridgeRequestError(400, "The password must have 12 to 72 plain characters.")
            record = {"user": user, "hash": self._hash_app_password(password)}
        elif action not in ("status", "copy", "remove"):
            raise BridgeRequestError(400, "Field 'action' is not known.")

        with self._caddy_lock:
            if action == "status":
                record = self._read_app_password(slug)
                if record is not None:
                    route_auth = self._route_has_basic_auth(slug)
                    if route_auth is False:
                        # A crash left the password saved on disk without basic_auth in the route file.
                        record = None
                    elif route_auth is True and not self._caddy_passwords_synced:
                        # Confirm Caddy actually loaded the protected route before reporting protected.
                        try:
                            self._validate_and_reload_caddy()
                            self._caddy_passwords_synced = True
                        except BridgeRequestError:
                            record = None
            else:
                if action == "copy":
                    source = validate_slug(payload.get("copyFrom"))
                    record = self._read_app_password(source)
                    if record is None:
                        raise BridgeRequestError(
                            409,
                            f'The password of "{source}" is no longer on this server. Turn it on again on its Address page.',
                        )
                self._rewrite_app_routes(dict.fromkeys(slugs, record))
        return {
            "slug": slug,
            "passwordProtected": record is not None,
            "passwordUser": record["user"] if record else None,
        }

    def check_app_addresses(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Visits every saved address of an app. The addresses come from the app's own route
        file and never from the request, so this cannot be used to look at other servers.
        """
        slug = validate_slug(payload.get("slug"))
        expect_password = payload.get("expectPassword") is True
        server_ips = _host_public_ips()
        raw_ip = payload.get("serverIp")
        if isinstance(raw_ip, str):
            try:
                server_ips.add(str(ipaddress.ip_address(raw_ip)))
            except ValueError:
                pass
        if not self._address_check_lock.acquire(timeout=20):
            raise BridgeRequestError(429, "Another address check is still running. Try again shortly.")
        try:
            with self._caddy_lock:
                password = self._read_app_password(slug)
                route = self._read_checkable_route(
                    slug, password, skip_legacy_rewrite=expect_password and password is None
                )
            if route is None:
                return {"slug": slug, "addresses": []}
            addresses = [{"domain": route["domain"], "redirect": False}, *route["extraDomains"]]
            results: dict[str, dict[str, Any]] = {}
            waiting = list(reversed(addresses))

            def work() -> None:
                while waiting:
                    try:
                        address = waiting.pop()
                    except IndexError:
                        return
                    results[address["domain"]] = _check_address(
                        address,
                        main_domain=route["domain"],
                        token=route["checkToken"],
                        needs_password=(password is not None) or expect_password,
                        server_ips=server_ips,
                        resolver=self.address_resolver,
                        probe=self.address_probe,
                    )

            threads = [
                threading.Thread(target=work, daemon=True, name="vpsagent-address")
                for _ in range(min(6, len(addresses)))
            ]
            deadline = time.monotonic() + 20.0
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(max(0.0, deadline - time.monotonic()))
            waiting.clear()
            return {
                "slug": slug,
                "addresses": [
                    results.get(address["domain"])
                    or {**address, "state": "unknown", "reason": "too_slow", "pointsTo": []}
                    for address in addresses
                ],
            }
        finally:
            self._address_check_lock.release()

    def _read_checkable_route(
        self,
        slug: str,
        password: dict[str, str] | None,
        *,
        skip_legacy_rewrite: bool = False,
    ) -> dict[str, Any] | None:
        """The app's route. One from before this check existed first gets its marker."""
        route_path = self._resolve_caddy_route_path(slug)

        def read() -> dict[str, Any] | None:
            if not os.path.exists(route_path):
                return None
            text = _read_regular_file_nofollow(
                route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
            )
            return _parse_app_route(slug, text)

        route = read()
        if route is not None and route["checkToken"] is None and not skip_legacy_rewrite:
            try:
                self._rewrite_app_routes({slug: password})
            except BridgeRequestError:
                return route
            route = read()
        return route
