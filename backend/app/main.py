import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select, text
from starlette.middleware.base import RequestResponseEndpoint

from app.api import auth, playground, settings, twitch, usage
from app.config import get_settings
from app.db import SessionLocal, engine
from app.logging_setup import configure_logging
from app.models import TwitchConnection

log = logging.getLogger(__name__)
STATIC_DIR = Path(__file__).parent / "static"


async def validate_twitch_tokens_hourly() -> None:
    while True:
        try:
            async with SessionLocal() as db:
                pairs = (await db.execute(select(TwitchConnection.tenant_id, TwitchConnection.kind))).all()
            for tenant_id, kind in pairs:
                async with SessionLocal() as db:
                    await twitch.validate_connection(db, tenant_id, kind)
        except Exception:
            log.exception("Twitch token validation pass failed")
        await asyncio.sleep(3600)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    configure_logging(get_settings().log_level)
    log.info("Starting", extra={"event": "app.start"})
    validator = asyncio.create_task(validate_twitch_tokens_hourly())
    yield
    validator.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await validator
    await engine.dispose()
    log.info("Stopped", extra={"event": "app.stop"})


app = FastAPI(title="Stream Assistant", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url="/api/openapi.json")

for router in (auth.router, settings.router, playground.router, usage.router, twitch.router):
    app.include_router(router)

_CSP = (
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
    "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
)


@app.middleware("http")
async def security_headers(request: Request, call_next: RequestResponseEndpoint) -> Response:
    response = await call_next(request)
    response.headers["Content-Security-Policy"] = _CSP
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    if get_settings().environment == "production":
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception) -> JSONResponse:
    log.exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse({"detail": "Internal server error"}, status_code=500)


@app.get("/api/health/live", tags=["health"])
async def live() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/health/ready", tags=["health"])
async def ready() -> JSONResponse:
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception:
        log.exception("Readiness check failed")
        return JSONResponse({"status": "unavailable", "database": "down"}, status_code=503)
    return JSONResponse({"status": "ok", "database": "up"})


# The compiled dashboard. Unknown non-API paths return index.html for client-side routing.
if STATIC_DIR.is_dir():
    app.mount("/assets", StaticFiles(directory=STATIC_DIR / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    async def spa(path: str) -> Response:
        if path.startswith("api/"):
            return JSONResponse({"detail": "Not found"}, status_code=404)
        file = (STATIC_DIR / path).resolve()
        if path and file.is_file() and file.is_relative_to(STATIC_DIR.resolve()):
            return FileResponse(file)
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})
