"""FastAPI application entrypoint for OpenLB Enterprise Control Plane."""

from contextlib import asynccontextmanager
import os
from pathlib import Path

from apscheduler.schedulers.background import BackgroundScheduler
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session

from app.config import settings
from app.database import Base, SessionLocal, engine, ensure_schema_migrations, get_db
from app.routers import acls, auth, certificates, clusters, observability, releases, routing
from app.security import verify_metrics_access
from app.services.acl_service import reclaim_expired_acl_entries
from app.services.metrics_service import collect_all_port_metrics
from app.services.seed_service import seed_initial_data
from app.services.telemetry_service import render_prometheus_metrics


@asynccontextmanager
async def lifespan(app: FastAPI):
    Base.metadata.create_all(bind=engine)
    ensure_schema_migrations()
    db = SessionLocal()
    try:
        seed_initial_data(db)
    finally:
        db.close()

    scheduler = None
    if os.getenv("DISABLE_SCHEDULER", "0") != "1":
        scheduler = BackgroundScheduler()
        scheduler.add_job(
            collect_all_port_metrics,
            "interval",
            seconds=max(15, settings.probe_interval_seconds),
            id="openlb_port_metrics_collector",
            max_instances=1,
            coalesce=True,
        )
        scheduler.add_job(
            reclaim_expired_acl_entries,
            "interval",
            seconds=60,
            id="openlb_acl_expiry_reclaimer",
            max_instances=1,
            coalesce=True,
        )
        scheduler.start()
    try:
        yield
    finally:
        if scheduler:
            scheduler.shutdown(wait=False)


app = FastAPI(
    title="OpenLB Enterprise Control Plane",
    version="1.1.0",
    lifespan=lifespan,
)

_allow_all_cors = "*" in settings.cors_origins
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if _allow_all_cors else settings.cors_origins,
    allow_credentials=not _allow_all_cors,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(clusters.router)
app.include_router(routing.router)
app.include_router(acls.router)
app.include_router(releases.router)
app.include_router(certificates.router)
app.include_router(observability.router)


@app.get("/api/health")
def health_check():
    return {"status": "ok", "engines": ["haproxy", "nginx", "keepalived"]}


@app.get("/metrics")
def prometheus_metrics_standard(
    request: Request,
    db: Session = Depends(get_db),
):
    """Standard /metrics alias for Prometheus and Nightingale scrapers."""
    verify_metrics_access(request)
    return PlainTextResponse(
        content=render_prometheus_metrics(db),
        media_type="text/plain; version=0.0.4; charset=utf-8",
    )


static_root = Path(settings.static_dir).resolve()
if static_root.exists() and (static_root / "index.html").is_file():
    assets_dir = static_root / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="API route not found")
        if full_path:
            try:
                candidate = (static_root / full_path).resolve()
                is_safe = candidate.is_relative_to(static_root)
            except (ValueError, OSError):
                is_safe = False
                candidate = None
            if not is_safe:
                raise HTTPException(status_code=404, detail="Not found")
            if candidate is not None and candidate.is_file():
                return FileResponse(str(candidate))
        return FileResponse(str(static_root / "index.html"))
