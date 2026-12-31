class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def remove_workload(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        raw_remove = payload.get("removeFiles", False)
        if not isinstance(raw_remove, bool):
            raise BridgeRequestError(400, "Field 'removeFiles' must be a boolean.")
        remove_files = raw_remove
        network_name = f"vpsagent-{slug}_app_net"

        self.big_backups.stop_for(slug, "The app was deleted meanwhile.")
        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(
                self.apps_root, slug, require_exists=False
            )
            compose_path = os.path.join(app_dir, "docker-compose.yml")
            if os.path.exists(app_dir) and os.path.lexists(compose_path):
                try:
                    with self._validated_compose_context(app_dir, slug) as (
                        validated_compose,
                        project_dir,
                    ):
                        self._run_docker(
                            [
                                *self._compose_cmd_base(
                                    slug, project_dir, validated_compose
                                ),
                                "down",
                                "--remove-orphans",
                            ],
                            timeout=60,
                            check=True,
                        )
                except BridgeRequestError as exc:
                    if exc.status_code != 400:
                        raise
                    self._compose_down_by_project(slug)
            else:
                self._compose_down_by_project(slug)

            with self._caddy_lock:
                self._run_docker(
                    ["network", "disconnect", network_name, self.caddy_container],
                    timeout=15,
                    check=False,
                )
                route_path = self._resolve_caddy_route_path(slug)
                if os.path.exists(route_path):
                    with open(route_path, "r", encoding="utf-8") as fh:
                        previous_content = fh.read()
                    os.unlink(route_path)
                    try:
                        self._validate_and_reload_caddy()
                    except Exception:
                        with open(route_path, "w", encoding="utf-8") as fh:
                            fh.write(previous_content)
                        os.chmod(route_path, 0o644)
                        raise
                # Also when sleeping was switched off before. The capital T of the date keeps this
                # away from the notes of an app with a longer name.
                self._run_docker(
                    ["exec", self.caddy_container, "sh", "-c", _REMOVE_VISITS_SCRIPT, "visits", slug],
                    timeout=15,
                    check=False,
                )
                # Kept with the app's files, and also when an AI deletes the app: creating
                # it again must not be a way around the password.
                if remove_files and payload.get("keepPassword") is not True:
                    self._write_app_password(slug, None)

            if remove_files and os.path.exists(app_dir):
                shutil.rmtree(app_dir)

            self._run_docker(
                [
                    "rmi",
                    "-f",
                    f"vpsagent-app-{slug}:latest",
                    f"vpsagent-app-{slug}:previous",
                ],
                timeout=20,
                check=False,
            )

            self._clear_host_health(slug)
            self._databases_up_for_backup.discard(slug)
            return {"ok": True, "slug": slug}

    def rollback_app(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        latest_tag = f"vpsagent-app-{slug}:latest"
        prev_tag = f"vpsagent-app-{slug}:previous"

        with self._lock_for(slug):
            prev_proc = self._run_docker(
                ["image", "inspect", "--format", "{{.Id}}", prev_tag],
                timeout=15,
                check=False,
            )
            if prev_proc.returncode != 0 or not prev_proc.stdout.strip():
                raise BridgeRequestError(
                    404,
                    f'No previous build image is available to roll back "{slug}".',
                )
            prev_id = prev_proc.stdout.strip().splitlines()[0].strip()

            cur_proc = self._run_docker(
                ["image", "inspect", "--format", "{{.Id}}", latest_tag],
                timeout=15,
                check=False,
            )
            cur_id = (
                cur_proc.stdout.strip().splitlines()[0].strip()
                if cur_proc.returncode == 0 and cur_proc.stdout.strip()
                else None
            )

            self._run_docker(["tag", prev_id, latest_tag], timeout=15, check=True)
            swapped = False
            if cur_id and cur_id != prev_id:
                swap_proc = self._run_docker(
                    ["tag", cur_id, prev_tag], timeout=15, check=False
                )
                swapped = swap_proc.returncode == 0

            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            try:
                with self._validated_compose_context(
                    app_dir,
                    slug,
                    prepare_volumes=True,
                    recursive_chown=False,
                    require_gpu_if_requested=True,
                ) as (compose_path, project_dir):
                    base = self._compose_cmd_base(slug, project_dir, compose_path)
                    self._clear_host_health(slug)
                    self._databases_up_for_backup.discard(slug)
                    self._run_docker(
                        [*base, "up", "-d", "--remove-orphans"], timeout=180
                    )
                    status = self._compose_status(slug, project_dir, compose_path)
                    status = self._resolve_overall_status(slug, status)
            except Exception:
                if cur_id:
                    self._run_docker(
                        ["tag", cur_id, latest_tag], timeout=15, check=False
                    )
                self._run_docker(
                    ["tag", prev_id, prev_tag], timeout=15, check=False
                )
                raise
            return {
                "ok": True,
                "slug": slug,
                "status": status,
                "swapped": swapped,
            }
