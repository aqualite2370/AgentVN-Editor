from contextlib import closing
from threading import Event, Thread
import sqlite3

import pytest
from fastapi.testclient import TestClient

from app.api.deps import get_app_settings, get_ai_provider
from app.core.config import Settings
from app.db.init_db import init_db
from app.main import create_app
from app.memory.manager import MemoryManager
from app.memory.scene_history import SceneMemoryConflict
from app.models.common import MemoryMode
from app.models.memory import MemoryUpdate
from app.services.memory_service import MemoryService


class FixedEmbeddings:
    def __init__(self):
        self.calls = 0

    def embed_text(self, _):
        self.calls += 1
        return [0.125, -0.625]


@pytest.fixture
def memory(tmp_path):
    with closing(sqlite3.connect(tmp_path / "memory.sqlite")) as conn:
        conn.row_factory = sqlite3.Row
        manager = MemoryManager(conn)
        yield MemoryService(manager, FixedEmbeddings()), conn


def update(**changes):
    return MemoryUpdate.model_validate({"summary_100": "fixture", **changes})


def relation(name):
    return {"source": "shared-a", "target": "shared-b", "relation": name, "source_scene_id": "shared-scene"}


def emotion(summary):
    return {"character_id": "shared-a", "summary": summary, "original_emotion": "calm",
            "current_emotion": "calm", "source_scene_id": "shared-scene"}


def test_apply_failure_leaves_no_partial_relation_writes(memory):
    service, conn = memory
    service.apply_update(update(new_relations=[relation("old")]), 1)
    conn.execute("""
        CREATE TRIGGER fail_emotion BEFORE INSERT ON episodic_memory
        BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END
    """)
    with pytest.raises(sqlite3.IntegrityError, match="fixture write failure"):
        service.apply_update(update(
            invalidated_relations=[{"source": "shared-a", "target": "shared-b", "relation": "old"}],
            new_relations=[relation("new")],
            emotion_snapshots=[emotion("never written")],
        ), 2)
    assert [(row.relation, row.is_active) for row in service.manager.get_relation_history()] == [("old", True)]


def test_migration_keeps_unowned_rows_out_of_project_context(tmp_path):
    with closing(sqlite3.connect(tmp_path / "legacy.sqlite")) as conn:
        conn.row_factory = sqlite3.Row
        init_db(conn)
        service = MemoryService(MemoryManager(conn), FixedEmbeddings())
        service.apply_update(update(new_relations=[relation("legacy")], emotion_snapshots=[emotion("unowned")]), 1)
        initial_ids = [service.manager.get_active_relations()[0].id, service.manager.list_memories()[0].id]
        # Reproduce the pre-scope tables, then initialize twice as separate launches do.
        conn.executescript("""
            DROP INDEX idx_relational_graph_project;
            DROP INDEX idx_episodic_memory_project;
            DROP TABLE scene_memory_operations;
            ALTER TABLE relational_graph DROP COLUMN project_id;
            ALTER TABLE episodic_memory DROP COLUMN project_id;
        """)
        init_db(conn)
        init_db(conn)
        assert [service.manager.get_active_relations()[0].id, service.manager.list_memories()[0].id] == initial_ids
        context = service.manager.build_generation_context(MemoryMode.HYBRID, 2, [0.125, -0.625], project_id="new-project")
        assert context.active_relations == context.emotional_memories == []


def test_same_identifiers_remain_separate_in_write_and_generation_context(memory):
    service, _ = memory
    service.apply_update(update(new_relations=[relation("legacy")]), 1)
    for project_id in ("project-A", "project-B"):
        service.apply_scene_operation(project_id, f"initial-{project_id}", [
            (1, update(new_relations=[relation("trusts")], emotion_snapshots=[emotion(project_id)])),
        ])
    def context(project_id):
        return service.manager.build_generation_context(
            MemoryMode.HYBRID, 2, [0.125, -0.625], "shared-a", project_id=project_id,
        )

    foreign_id = context("project-B").active_relations[0].id
    service.apply_scene_operation("project-A", "change", [(2, update(invalidated_relations=[
        {"relation_id": foreign_id},
        {"source": "shared-a", "target": "shared-b", "relation": "trusts"},
    ]))])
    assert not context("project-A").active_relations
    assert [row.id for row in context("project-B").active_relations] == [foreign_id]
    assert [row.summary for row in context("project-A").emotional_memories] == ["project-A"]
    assert [row.summary for row in context("project-B").emotional_memories] == ["project-B"]
    assert [row.relation for row in context(None).active_relations] == ["legacy"]


def test_batched_operation_and_ledger_rollback_together(memory):
    service, conn = memory
    service.apply_scene_operation("A", "seed", [(1, update(new_relations=[relation("old")]))])
    conn.execute("""
        CREATE TRIGGER fail_receipt BEFORE INSERT ON scene_memory_operations
        WHEN NEW.operation_id = 'batched'
        BEGIN SELECT RAISE(ABORT, 'fixture ledger failure'); END
    """)
    batch = [
        (2, update(invalidated_relations=[{"relation": "old"}], new_relations=[relation("new")])),
        (3, update(emotion_snapshots=[emotion("fixture")])),
    ]
    with pytest.raises(sqlite3.IntegrityError, match="fixture ledger failure"):
        service.apply_scene_operation("A", "batched", batch)
    assert [(row["relation"], row["is_active"]) for row in conn.execute("SELECT * FROM relational_graph")] == [("old", 1)]
    assert not conn.execute("SELECT id FROM episodic_memory").fetchone()
    assert not conn.execute("SELECT * FROM scene_memory_operations WHERE operation_id = 'batched'").fetchone()
    conn.execute("DROP TRIGGER fail_receipt")
    assert service.apply_scene_operation("A", "batched", batch).model_dump() == {
        "invalidated_relations": 1, "new_relations": 1, "emotion_snapshots": 1,
    }
    calls = service.provider.calls
    service.apply_scene_operation("A", "batched", batch)
    assert service.provider.calls == calls


def test_http_replays_exact_rows_and_rejects_stale_or_foreign_requests(tmp_path):
    db = tmp_path / "route.sqlite"
    provider = FixedEmbeddings()
    app = create_app()
    app.dependency_overrides[get_app_settings] = lambda: Settings(DATABASE_PATH=str(db))
    app.dependency_overrides[get_ai_provider] = lambda: provider
    with TestClient(app) as client, closing(sqlite3.connect(db)) as conn:
        def apply(project_id, operation_id, *updates):
            return client.post("/api/memory/scene-operations/apply", json={
                "project_id": project_id, "operation_id": operation_id,
                "updates": [{"chapter": chapter, "update": data.model_dump(mode="json")} for chapter, data in updates],
            })

        def replay(project_id, operation_id, revision, applied):
            return client.post("/api/memory/scene-operations/replay", json={
                "project_id": project_id, "operation_id": operation_id, "revision": revision, "applied": applied,
            })

        def rows():
            return [conn.execute(f"SELECT * FROM {table} ORDER BY id").fetchall()
                    for table in ("relational_graph", "episodic_memory")]

        assert apply("A", "seed-A", (1, update(new_relations=[relation("old")]))).status_code == 200
        assert apply("B", "seed-B", (1, update(new_relations=[relation("old")]))).status_code == 200
        before = rows()
        result = apply("A", "change",
                       (2, update(invalidated_relations=[{"relation": "old"}], new_relations=[relation("new")])),
                       (3, update(emotion_snapshots=[emotion("kept vector")])))
        assert result.json() == {"invalidated_relations": 1, "new_relations": 1, "emotion_snapshots": 1}
        after = rows()
        assert client.get("/api/memories", params={"project_id": "A"}).json()[0]["embedding"] == [0.125, -0.625]
        assert client.get("/api/memories", params={"project_id": "B"}).json() == []
        assert client.get("/api/relations", params={"project_id": "B"}).json()[0]["relation"] == "old"
        assert replay("B", "change", 0, False).status_code == 409
        assert rows() == after
        assert replay("A", "change", 0, False).json() == {"revision": 1}
        assert rows() == before
        assert replay("A", "change", 0, False).json() == {"revision": 1}
        assert replay("A", "change", 1, True).json() == {"revision": 2}
        assert rows() == after
        assert replay("A", "change", 0, False).status_code == 409
        assert rows() == after

        with conn:
            conn.execute("UPDATE episodic_memory SET last_accessed_chapter = 8 WHERE project_id = 'A'")
            conn.execute("""
                CREATE TRIGGER fail_replay BEFORE DELETE ON episodic_memory
                BEGIN SELECT RAISE(ABORT, 'fixture replay failure'); END
            """)
        before_failure = rows()
        assert replay("A", "change", 2, False).status_code == 500
        assert rows() == before_failure
        with conn:
            conn.execute("DROP TRIGGER fail_replay")
            conn.execute("UPDATE episodic_memory SET summary = 'outside edit' WHERE project_id = 'A'")
        before_conflict = rows()
        assert replay("A", "change", 2, False).status_code == 409
        assert rows() == before_conflict
        with conn:
            conn.execute("UPDATE episodic_memory SET summary = 'kept vector' WHERE project_id = 'A'")
        assert replay("A", "change", 2, False).json() == {"revision": 3}
        assert rows() == before
        assert replay("A", "change", 3, True).json() == {"revision": 4}
        assert rows() == after
        assert provider.calls == 1


def test_undo_fences_late_apply_even_when_redone(memory):
    service, conn = memory
    db = conn.execute("PRAGMA database_list").fetchone()["file"]
    embedding_started = Event()
    release_embedding = Event()
    outcomes = []

    class SlowEmbedding:
        def embed_text(self, _):
            embedding_started.set()
            if not release_embedding.wait(5):
                raise TimeoutError("fixture did not release embedding")
            return [0.125, -0.625]

    def slow_apply():
        try:
            with closing(sqlite3.connect(db)) as worker_conn:
                worker_conn.row_factory = sqlite3.Row
                worker = MemoryService(MemoryManager(worker_conn), SlowEmbedding())
                outcome = worker.apply_scene_operation("A", "slow", [(5, update(emotion_snapshots=[emotion("late")]))])
                outcomes.append(outcome.emotion_snapshots)
        except Exception as exc:
            outcomes.append(exc)

    thread = Thread(target=slow_apply)
    thread.start()
    try:
        assert embedding_started.wait(5)
        assert service.replay_scene_operation("A", "slow", revision=0, applied=False) == 1
        assert service.replay_scene_operation("A", "slow", revision=1, applied=True) == 2
        with pytest.raises(SceneMemoryConflict):
            service.replay_scene_operation("B", "slow", revision=0, applied=False)
    finally:
        release_embedding.set()
        thread.join(5)
    assert outcomes == [0]
    assert not conn.execute("SELECT * FROM episodic_memory").fetchone()
