"""UIF-003 candidate: executable acceptance model, NOT production code.
Run: python3 uif003_dispatch_contract.py -v
Dependencies: Python standard library only. Creates two temporary SQLite files.
No network, shell-outs, production credentials, repository writes, or real worker.
"""
import contextlib
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from uuid import uuid4


@contextlib.contextmanager
def tx(path):
    """A separate durable transaction; restart never reuses a connection."""
    db = sqlite3.connect(path, timeout=5)
    try:
        with db:
            yield db
    finally:
        db.close()


class Candidate:
    # receipt/source/installation identity has been verified upstream, not modeled.
    def __init__(self, directory):
        self.local = Path(directory) / "candidate.sqlite"
        self.external = Path(directory) / "fake_provider.sqlite"
        with tx(self.local) as c:
            c.execute("""CREATE TABLE IF NOT EXISTS intents (
                receipt TEXT PRIMARY KEY, tenant TEXT NOT NULL, ref TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'received', approved INT DEFAULT 0,
                binding INT DEFAULT 1, policy INT DEFAULT 0, budget INT DEFAULT 0,
                compute INT DEFAULT 0, result INTEGER, UNIQUE(tenant, ref))""")
        with tx(self.external) as p:
            # Deliberately no uniqueness protection: blind duplicate calls are visible.
            p.execute("CREATE TABLE IF NOT EXISTS calls (result INTEGER PRIMARY KEY, receipt TEXT NOT NULL)")

    def intake(self, tenant, ref):
        with tx(self.local) as c:
            c.execute("INSERT INTO intents(receipt,tenant,ref) VALUES(?,?,?) ON CONFLICT(tenant,ref) DO NOTHING",
                      (uuid4().hex, tenant, ref))
            return c.execute("SELECT receipt FROM intents WHERE tenant=? AND ref=?", (tenant, ref)).fetchone()[0]

    def setup_grants(self, tenant, rid, approved=1, binding=1, policy=1, budget=1, compute=1):
        # Test fixture writes only; a connector must never own this function in Runtime.
        with tx(self.local) as c:
            c.execute("UPDATE intents SET approved=?,binding=?,policy=?,budget=?,compute=? WHERE receipt=? AND tenant=?",
                      (approved, binding, policy, budget, compute, rid, tenant))

    def state(self, tenant, rid):
        with tx(self.local) as c:
            return c.execute("SELECT state,result FROM intents WHERE receipt=? AND tenant=?", (rid, tenant)).fetchone()

    def calls(self, rid):
        with tx(self.external) as p:
            return list(p.execute("SELECT result FROM calls WHERE receipt=? ORDER BY result", (rid,)))

    def dispatch(self, tenant, rid, stop=None):
        # A claim is the durable "may have called" boundary. A killed worker never
        # sets itself back to received. The provider does NOT deduplicate for us.
        if stop == "before_claim":
            raise InterruptedError()
        with tx(self.local) as c:
            n = c.execute("""UPDATE intents SET state='outcome_unknown'
                WHERE receipt=? AND tenant=? AND state='received' AND approved=1
                AND binding=1 AND policy=1 AND budget=1 AND compute=1""", (rid, tenant)).rowcount
        if not n:
            return
        if stop == "after_claim":
            raise InterruptedError()
        with tx(self.external) as p:
            result = p.execute("INSERT INTO calls(receipt) VALUES(?)", (rid,)).lastrowid
        if stop == "after_effect":
            raise InterruptedError()
        self.finish(tenant, rid, result)

    def finish(self, tenant, rid, result):
        with tx(self.local) as c:
            c.execute("UPDATE intents SET state='done',result=? WHERE receipt=? AND tenant=? AND state='outcome_unknown'",
                      (result, rid, tenant))

    def reconcile(self, tenant, rid, lookup=True):
        if self.state(tenant, rid) != ("outcome_unknown", None) or not lookup:
            return
        observed = self.calls(rid)
        # A positive, single provider result tied to the immutable receipt is evidence.
        # Missing/ambiguous observations do NOT imply it is safe to try again.
        if len(observed) == 1:
            self.finish(tenant, rid, observed[0][0])


class Contract(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.app = Candidate(self.tmp.name)
        self.t = "tenant-a"
        self.r = self.app.intake(self.t, "order-1")

    def grants(self, **kw):
        self.app.setup_grants(self.t, self.r, **kw)

    def send(self, stop=None):
        self.app.dispatch(self.t, self.r, stop)

    def crash(self, point):
        with self.assertRaises(InterruptedError):
            self.send(point)
        self.app = Candidate(self.tmp.name)

    def assert_progress(self, state, count):
        self.assertEqual(self.app.state(self.t, self.r)[0], state)
        self.assertEqual(len(self.app.calls(self.r)), count)

    def test_01_receipt_and_replay_alone_do_not_execute(self):
        self.assertEqual(self.r, self.app.intake(self.t, "order-1"))
        self.send()
        self.assert_progress("received", 0)

    def test_02_every_gate_is_required(self):
        for gate in ("approved","binding","policy","budget","compute"):
            with self.subTest(gate=gate):
                self.grants(**{gate: 0})
                self.send()
                self.assert_progress("received", 0)

    def test_03_tenant_boundary(self):
        self.grants()
        other = self.app.intake("tenant-b","order-1")
        self.assertNotEqual(other, self.r)
        self.app.dispatch("tenant-b",self.r)
        self.assertIsNone(self.app.state("tenant-b",self.r))
        self.assert_progress("received", 0)

    def test_04_before_claim_can_resume(self):
        self.grants()
        self.crash("before_claim")
        self.assert_progress("received", 0)
        self.send()
        self.assert_progress("done", 1)

    def test_05_after_claim_before_effect_is_conservative(self):
        self.grants()
        self.crash("after_claim")
        self.send()
        self.app.reconcile(self.t,self.r)
        self.assert_progress("outcome_unknown", 0)

    def test_06_effect_but_no_ack_no_blind_retry(self):
        self.grants()
        self.crash("after_effect")
        self.app.reconcile(self.t,self.r,lookup=False)
        self.send()
        self.assert_progress("outcome_unknown", 1)
        self.app.reconcile(self.t,self.r)
        self.send()
        self.assert_progress("done", 1)
        self.assertEqual(self.app.state(self.t,self.r)[1],self.app.calls(self.r)[0][0])

    def test_07_simultaneous_workers_make_one_call(self):
        self.grants()
        gate = Barrier(2)
        def worker():
            gate.wait(timeout=5)
            self.send()
        with ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(worker) for _ in range(2)]
            for future in futures:
                future.result()
        self.assert_progress("done", 1)

    def test_08_revoked_binding_blocks_unclaimed_work_after_restart(self):
        self.grants()
        self.crash("before_claim")
        self.grants(binding=0)
        self.send()
        self.assert_progress("received", 0)

    def test_09_duplicate_observations_require_investigation(self):
        self.grants()
        self.crash("after_effect")
        # Inject contradictory fixture evidence; never call an adapter to simulate this.
        with tx(self.app.external) as p:
            p.execute("INSERT INTO calls(receipt) VALUES(?)", (self.r,))
        self.app.reconcile(self.t,self.r)
        self.send()
        self.assert_progress("outcome_unknown", 2)


if __name__ == "__main__":
    unittest.main()
