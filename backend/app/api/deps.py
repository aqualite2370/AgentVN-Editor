"""FastAPI dependency providers."""

from collections.abc import AsyncIterator, Iterator
from functools import lru_cache
from fastapi import Depends, Request

from app.ai.generator import AIGenerator
from app.ai.provider import AIProvider
from app.core.config import Settings, get_settings
from app.db.database import get_connection
from app.memory.manager import MemoryManager
from app.services.generation_service import GenerationService
from app.services.memory_service import MemoryService
from app.services.novel_processing_service import NovelProcessingService
from app.services.project_state_service import ProjectStateService


@lru_cache
def get_app_settings() -> Settings:
    return get_settings()


@lru_cache
def get_ai_provider() -> AIProvider:
    return AIProvider(get_app_settings())


def get_memory_manager(settings: Settings = Depends(get_app_settings)) -> Iterator[MemoryManager]:
    # FastAPI may dispatch dependency setup, handler and cleanup to different workers.
    # Requests still each get their own SQLite connection and transaction boundary.
    conn = get_connection(settings, check_same_thread=False)
    try:
        yield MemoryManager(conn, settings, initialized=True)
    finally:
        conn.close()


@lru_cache
def get_ai_generator() -> AIGenerator:
    return AIGenerator(get_ai_provider())


def get_generation_service(manager: MemoryManager = Depends(get_memory_manager)) -> GenerationService:
    return GenerationService(manager, get_ai_generator(), get_ai_provider())


def get_memory_service(
    manager: MemoryManager = Depends(get_memory_manager), provider: AIProvider = Depends(get_ai_provider),
) -> MemoryService:
    return MemoryService(manager, provider)


async def get_project_state_service(request: Request) -> AsyncIterator[ProjectStateService]:
    settings = get_app_settings()
    conn = get_connection(settings)
    try:
        yield ProjectStateService(
            conn,
            asset_root=settings.resolved_database_path.parent / "project_assets",
            asset_public_url_prefix=f"{str(request.base_url).rstrip('/')}/api/project/assets",
        )
    finally:
        conn.close()


async def get_novel_processing_service() -> AsyncIterator[NovelProcessingService]:
    settings = get_app_settings()
    conn = get_connection(settings)
    try:
        yield NovelProcessingService(conn, settings.novel)
    finally:
        conn.close()
