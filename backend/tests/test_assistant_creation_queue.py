import sqlite3
import multiprocessing
import time
from pathlib import Path

from app.db.init_db import init_db
from app.services.assistant_creation_queue import AssistantCreationQueue


def open_queue(path: Path) -> AssistantCreationQueue:
    conn = sqlite3.connect(path, timeout=2)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    init_db(conn)
    return AssistantCreationQueue(conn, lease_seconds=2)

def claim_in_process(path: Path, worker: str, barrier, results, release) -> None:
    queue = open_queue(path)
    barrier.wait()
    item = queue.claim_next(worker)
    results.put(item.id if item else None)
    release.wait(10)
    queue.close()


def test_two_independent_connections_share_one_global_running_lease(tmp_path: Path) -> None:
    database_path = tmp_path / "queue.db"
    first = open_queue(database_path)
    second = open_queue(database_path)
    first.enqueue(
        process_id="process-1",
        project_id="project-a",
        project_title="工程 A",
        conversation_id="conversation-a",
        payload={"user_request": "a"},
    )
    first.enqueue(
        process_id="process-2",
        project_id="project-b",
        project_title="工程 B",
        conversation_id="conversation-b",
        payload={"user_request": "b"},
    )

    context = multiprocessing.get_context("spawn")
    barrier = context.Barrier(2)
    results = context.Queue()
    release = context.Event()
    workers = [
        context.Process(target=claim_in_process, args=(database_path, "worker-a", barrier, results, release)),
        context.Process(target=claim_in_process, args=(database_path, "worker-b", barrier, results, release)),
    ]
    try:
        for worker in workers:
            worker.start()
        claimed = [results.get(timeout=10), results.get(timeout=10)]
        assert sum(item is not None for item in claimed) == 1
        running = first.list_processes()
        assert [item.status for item in running].count("running") == 1
    finally:
        release.set()
        for worker in workers:
            worker.join(10)
            if worker.is_alive():
                worker.terminate()
                worker.join()
    first.close()
    second.close()


def test_cancel_and_result_are_visible_across_connections(tmp_path: Path) -> None:
    database_path = tmp_path / "queue.db"
    first = open_queue(database_path)
    second = open_queue(database_path)
    first.enqueue(
        process_id="process-cancel",
        project_id="project-a",
        project_title="工程 A",
        conversation_id="conversation-a",
        payload={"user_request": "a"},
    )

    claimed = first.claim_next("worker-a")
    assert claimed is not None
    assert second.request_cancel("process-cancel") == "cancelling"
    assert first.get_process("process-cancel").status == "cancelling"
    assert first.complete("process-cancel", "worker-a", {"name": "must-not-complete"}) == "cancelled"
    assert second.get_process("process-cancel").status == "cancelled"
    first.close()
    second.close()


def test_workers_claim_global_submission_order_without_skipping_other_process(tmp_path: Path) -> None:
    database_path = tmp_path / "queue.db"
    first = open_queue(database_path)
    second = open_queue(database_path)
    first.enqueue(
        process_id="first-process",
        project_id="project-a",
        project_title="工程 A",
        conversation_id="conversation-a",
        payload={"user_request": "first"},
    )
    second.enqueue(
        process_id="second-process",
        project_id="project-b",
        project_title="工程 B",
        conversation_id="conversation-b",
        payload={"user_request": "second"},
    )

    assert second.claim_next("worker-b", eligible_ids={"second-process"}) is None
    first_claim = first.claim_next("worker-a", eligible_ids={"first-process"})
    assert first_claim is not None and first_claim.id == "first-process"
    assert first.complete("first-process", "worker-a", {"ok": True}) == "completed"
    second_claim = second.claim_next("worker-b", eligible_ids={"second-process"})
    assert second_claim is not None and second_claim.id == "second-process"
    second.close()
    first.close()


def test_live_owner_heartbeats_queued_work_while_waiting_for_global_worker(tmp_path: Path) -> None:
    database_path = tmp_path / "queue.db"
    owner = open_queue(database_path)
    other = open_queue(database_path)
    owner.lease_ms = 80
    owner.enqueue(
        process_id="long-wait-process",
        project_id="project-a",
        project_title="工程 A",
        conversation_id="conversation-a",
        payload={"user_request": "wait"},
    )
    time.sleep(0.04)
    assert owner.heartbeat("long-wait-process", "owner-worker")
    time.sleep(0.06)
    assert other.claim_next("other-worker", eligible_ids={"another-process"}) is None
    assert owner.get_process("long-wait-process").status == "queued"
    owner.close()
    other.close()


def test_expired_lease_does_not_duplicate_work_and_crash_is_reported(tmp_path: Path) -> None:
    database_path = tmp_path / "queue.db"
    first = open_queue(database_path)
    second = open_queue(database_path)
    first.enqueue(
        process_id="process-recover",
        project_id="project-a",
        project_title="工程 A",
        conversation_id="conversation-a",
        payload={"user_request": "a"},
    )
    assert first.claim_next("crashed-worker") is not None
    time.sleep(2.1)
    assert second.claim_next("replacement-worker") is None, "live execution lock forbids duplicate requests"
    first.close()
    assert second.claim_next("replacement-worker") is None, "crashed work must not replay a model request"
    assert second.get_process("process-recover").status == "failed"
    assert second.get_process("process-recover").error_code == "worker_lost"
    second.close()
