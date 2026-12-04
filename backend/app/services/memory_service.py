"""Memory application service."""

from app.ai.provider import AIProvider
from app.memory.manager import MemoryManager
from app.memory.scene_history import SceneMemoryHistory
from app.models.memory import MemoryUpdate
from app.schemas.responses import ApplyMemoryUpdateResponse


class MemoryService:
    """Coordinates memory mutations and embedding creation."""

    def __init__(self, manager: MemoryManager, provider: AIProvider) -> None:
        self.manager = manager
        self.provider = provider
        self.scene_history = SceneMemoryHistory(manager)

    def apply_update(self, update: MemoryUpdate, chapter: int) -> ApplyMemoryUpdateResponse:
        embeddings = [self.provider.embed_text(snapshot.summary) for snapshot in update.emotion_snapshots]
        result = self.manager.apply_update(update, chapter, embeddings)
        return ApplyMemoryUpdateResponse(**result)

    def apply_scene_operation(
        self, project_id: str, operation_id: str, updates: list[tuple[int, MemoryUpdate]],
    ) -> ApplyMemoryUpdateResponse:
        result = self.scene_history.apply(project_id, operation_id, updates, self.provider.embed_text)
        return ApplyMemoryUpdateResponse(**result)

    def replay_scene_operation(self, project_id: str, operation_id: str, *, revision: int, applied: bool) -> int:
        return self.scene_history.replay(project_id, operation_id, revision=revision, applied=applied)
