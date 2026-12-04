"""Memory routes."""

from fastapi import APIRouter, Depends, HTTPException, Query

from app.api.deps import get_memory_manager, get_memory_service
from app.memory.chronicle_graph import ChronicleGraph
from app.memory.emotion_trace import EmotionTrace
from app.memory.manager import MemoryManager
from app.memory.scene_history import SceneMemoryConflict, SceneMemoryHistory
from app.models.memory import EpisodicMemory, MemoryUpdate, RelationEdge
from app.schemas.requests import ApplySceneMemoryRequest, ReplaySceneMemoryRequest, SetMemoryModeRequest
from app.schemas.responses import ApplyMemoryUpdateResponse, MemoryModeResponse, ReplaySceneMemoryResponse
from app.services.memory_service import MemoryService

router = APIRouter()


@router.post("/memory/apply_update", response_model=ApplyMemoryUpdateResponse)
def apply_update(
    update: MemoryUpdate,
    chapter: int = Query(default=0, ge=0),
    service: MemoryService = Depends(get_memory_service),
) -> ApplyMemoryUpdateResponse:
    return service.apply_update(update, chapter)


@router.post("/memory/scene-operations/apply", response_model=ApplyMemoryUpdateResponse)
def apply_scene_memory(
    request: ApplySceneMemoryRequest,
    service: MemoryService = Depends(get_memory_service),
) -> ApplyMemoryUpdateResponse:
    try:
        return service.apply_scene_operation(
            request.project_id, request.operation_id, [(entry.chapter, entry.update) for entry in request.updates],
        )
    except SceneMemoryConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/memory/scene-operations/replay", response_model=ReplaySceneMemoryResponse)
def replay_scene_memory(
    request: ReplaySceneMemoryRequest,
    manager: MemoryManager = Depends(get_memory_manager),
) -> ReplaySceneMemoryResponse:
    try:
        revision = SceneMemoryHistory(manager).replay(
            request.project_id, request.operation_id, revision=request.revision, applied=request.applied,
        )
    except SceneMemoryConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return ReplaySceneMemoryResponse(revision=revision)


@router.get("/relations", response_model=list[RelationEdge])
def relations(
    source: str | None = None,
    target: str | None = None,
    project_id: str | None = Query(default=None, min_length=1, max_length=200),
    manager: MemoryManager = Depends(get_memory_manager),
) -> list[RelationEdge]:
    return ChronicleGraph(manager.conn, project_id).get_active_relations(source=source, target=target)


@router.get("/relations/history", response_model=list[RelationEdge])
def relation_history(
    source: str | None = None,
    target: str | None = None,
    project_id: str | None = Query(default=None, min_length=1, max_length=200),
    manager: MemoryManager = Depends(get_memory_manager),
) -> list[RelationEdge]:
    return ChronicleGraph(manager.conn, project_id).get_relation_history(source=source, target=target)


@router.get("/memories", response_model=list[EpisodicMemory])
def memories(
    character_id: str | None = Query(default=None),
    project_id: str | None = Query(default=None, min_length=1, max_length=200),
    manager: MemoryManager = Depends(get_memory_manager),
) -> list[EpisodicMemory]:
    return EmotionTrace(manager.conn, manager.settings, project_id).list_memories(character_id=character_id)


@router.get("/memory/mode", response_model=MemoryModeResponse)
def get_memory_mode(manager: MemoryManager = Depends(get_memory_manager)) -> MemoryModeResponse:
    return MemoryModeResponse(memory_mode=manager.get_memory_mode())


@router.post("/memory/mode", response_model=MemoryModeResponse)
def set_memory_mode(
    request: SetMemoryModeRequest,
    manager: MemoryManager = Depends(get_memory_manager),
) -> MemoryModeResponse:
    return MemoryModeResponse(memory_mode=manager.set_memory_mode(request.memory_mode))
