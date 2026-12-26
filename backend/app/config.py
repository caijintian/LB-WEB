"""Application configuration loaded from environment variables and optional .env files."""

import json
import os
from pathlib import Path
import secrets
import sys


def _load_dotenv_file(env_path: Path) -> None:
    """Lightweight built-in .env parser so standalone binary works with zero external dotenv deps."""
    if not env_path.is_file():
        return
    try:
        for raw_ln in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            ln = raw_ln.strip()
            if not ln or ln.startswith("#") or "=" not in ln:
                continue
            k, v = ln.split("=", 1)
            key = k.strip()
            val = v.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except Exception:
        pass


def _load_or_init_local_secrets(data_dir: Path) -> dict:
    """Persist installation-unique random secrets when MASTER_KEY / JWT_SECRET are unset in env."""
    secrets_file = data_dir / ".openlb_secrets.json"
    data: dict = {}
    if secrets_file.is_file():
        try:
            loaded = json.loads(secrets_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except Exception:
            data = {}
    changed = False
    if not data.get("master_key"):
        data["master_key"] = secrets.token_urlsafe(32)
        changed = True
    if not data.get("jwt_secret"):
        data["jwt_secret"] = secrets.token_urlsafe(32)
        changed = True
    if changed:
        try:
            secrets_file.write_text(json.dumps(data, indent=2), encoding="utf-8")
            try:
                os.chmod(secrets_file, 0o600)
            except OSError:
                pass
        except OSError:
            pass
    return data


class Settings:
    def __init__(self) -> None:
        is_frozen = bool(getattr(sys, "frozen", False))
        if is_frozen:
            exec_dir = Path(sys.executable).resolve().parent
            bundle_dir = Path(getattr(sys, "_MEIPASS", str(exec_dir))).resolve()
            explicit_env = os.getenv("OPENLB_ENV_FILE", "").strip()
            if explicit_env:
                _load_dotenv_file(Path(explicit_env))
            _load_dotenv_file(Path.cwd() / ".env")
            _load_dotenv_file(exec_dir / ".env")
            default_data_dir = exec_dir / "data"
            default_static_dir = bundle_dir / "static_dist"
        else:
            base_dir = Path(__file__).resolve().parent.parent
            explicit_env = os.getenv("OPENLB_ENV_FILE", "").strip()
            if explicit_env:
                _load_dotenv_file(Path(explicit_env))
            _load_dotenv_file(base_dir / ".env")
            _load_dotenv_file(base_dir.parent / ".env")
            default_data_dir = base_dir / "data"
            default_static_dir = base_dir / "static_dist"

        self.data_dir = Path(os.getenv("DATA_DIR", str(default_data_dir))).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)

        default_db = f"sqlite:///{(self.data_dir / 'openlb.db').as_posix()}"
        self.database_url = os.getenv("DATABASE_URL", default_db)

        env_master = os.getenv("MASTER_KEY", "").strip()
        env_jwt = os.getenv("JWT_SECRET", "").strip()
        local_secrets = (
            _load_or_init_local_secrets(self.data_dir)
            if (not env_master or not env_jwt)
            else {}
        )

        self.master_key = env_master or local_secrets["master_key"]
        self.previous_master_key = os.getenv("PREVIOUS_MASTER_KEY", "").strip()
        self.jwt_secret = env_jwt or local_secrets["jwt_secret"]
        self.jwt_expire_minutes = int(os.getenv("JWT_EXPIRE_MINUTES", "720"))

        self.default_admin_user = os.getenv("ADMIN_USERNAME", "admin")
        self.default_admin_password = os.getenv("ADMIN_PASSWORD", "admin")

        self.static_dir = Path(
            os.getenv("STATIC_DIST_DIR", str(default_static_dir))
        ).resolve()

        self.probe_interval_seconds = int(os.getenv("PROBE_INTERVAL_SECONDS", "15"))

        raw_cors = os.getenv("CORS_ORIGINS", "*").strip()
        self.cors_origins = [x.strip() for x in raw_cors.split(",") if x.strip()] or ["*"]

        self.metrics_token = os.getenv("METRICS_TOKEN", "").strip()
        raw_proxies = os.getenv("TRUSTED_PROXIES", "127.0.0.1,::1").strip()
        self.trusted_proxies = [x.strip() for x in raw_proxies.split(",") if x.strip()]


settings = Settings()
