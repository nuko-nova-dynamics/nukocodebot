import asyncio
import importlib.util
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

os.environ.setdefault('GRAPHITI_API_KEY', 'test-api-key')

SERVER_PATH = Path(__file__).with_name('server.py')
SPEC = importlib.util.spec_from_file_location('nuko_graphiti_server', SERVER_PATH)
assert SPEC is not None and SPEC.loader is not None
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)

from falkordb.asyncio import FalkorDB
from graphiti_core import Graphiti
from graphiti_core.cross_encoder.client import CrossEncoderClient
from graphiti_core.driver.falkordb_driver import FalkorDriver
from graphiti_core.embedder.client import EmbedderClient
from graphiti_core.errors import GroupIdValidationError
from graphiti_core.llm_client.client import LLMClient
from graphiti_core.llm_client.config import LLMConfig


def _find_falkordb_binaries() -> tuple[str, str]:
    candidates = [
        Path(sys.prefix) / 'bin' / 'redis-server',
        Path(sys.executable).parent / 'redis-server',
    ]
    redis_server = next((path for path in candidates if path.exists()), None)
    if redis_server is None:
        raise RuntimeError('Could not locate bundled redis-server in current Python environment')
    for base in sys.path:
        candidate = Path(base) / 'redislite' / 'bin' / 'falkordb.so'
        if candidate.exists():
            return str(redis_server), str(candidate)
    raise RuntimeError('Could not locate falkordb.so in current Python environment')


class FakeEmbedder(EmbedderClient):
    def __init__(self, vector: list[float] | None = None, delay: float = 0.0, fail: bool = False):
        self.vector = vector if vector is not None else [0.03] * 1024
        self.delay = delay
        self.fail = fail
        self.calls: list[list[str]] = []

    async def create(self, input_data: str | list[str]) -> list[float]:
        items = [input_data] if isinstance(input_data, str) else list(input_data)
        self.calls.append(items)
        if self.delay > 0:
            await asyncio.sleep(self.delay)
        if self.fail:
            raise RuntimeError('embedder unavailable')
        return list(self.vector)


class StubLLMClient(LLMClient):
    def __init__(self) -> None:
        super().__init__(LLMConfig(api_key='unused', model='unused'))

    async def _generate_response(
        self, messages, response_model=None, max_tokens=100, model_size=None
    ):
        raise AssertionError('LLM should not be called during search')


class StubCrossEncoder(CrossEncoderClient):
    async def rank(self, query: str, passages: list[str]) -> list[tuple[str, float]]:
        raise AssertionError('CrossEncoder should not be called during RRF search')


class EmbedQueryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        server.query_embed_cache.clear()
        server.query_embed_inflight.clear()

    def tearDown(self) -> None:
        server.query_embed_cache.clear()
        server.query_embed_inflight.clear()

    async def test_single_flight_deduplicates_concurrent_searches(self) -> None:
        embedder = FakeEmbedder(vector=[0.25, 0.75], delay=0.05)
        client = SimpleNamespace(embedder=embedder)

        v1, v2 = await asyncio.gather(
            server.embed_query(client, 'hello\nworld'),
            server.embed_query(client, 'hello world'),
        )
        self.assertEqual(v1, [0.25, 0.75])
        self.assertEqual(v2, [0.25, 0.75])
        self.assertEqual(len(embedder.calls), 1)
        self.assertEqual(embedder.calls[0], ['hello world'])

        # Subsequent call hits LRU cache without calling embedder again.
        v3 = await server.embed_query(client, 'hello world')
        self.assertEqual(v3, [0.25, 0.75])
        self.assertEqual(len(embedder.calls), 1)

    async def test_cancelling_first_waiter_does_not_cancel_second(self) -> None:
        embedder = FakeEmbedder(vector=[0.5, 0.5], delay=0.08)
        client = SimpleNamespace(embedder=embedder)

        t1 = asyncio.create_task(server.embed_query(client, 'shared query'))
        t2 = asyncio.create_task(server.embed_query(client, 'shared query'))
        await asyncio.sleep(0.01)
        t1.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await t1
        self.assertEqual(await t2, [0.5, 0.5])
        self.assertEqual(len(embedder.calls), 1)

    async def test_embedder_errors_are_not_cached(self) -> None:
        embedder = FakeEmbedder(fail=True, delay=0.01)
        client = SimpleNamespace(embedder=embedder)

        with self.assertRaises(RuntimeError):
            await server.embed_query(client, 'retry me')
        self.assertNotIn('retry me', server.query_embed_cache)
        self.assertNotIn('retry me', server.query_embed_inflight)

        embedder.fail = False
        self.assertEqual(await server.embed_query(client, 'retry me'), embedder.vector)

    async def test_embed_cache_evicts_oldest_entries(self) -> None:
        embedder = FakeEmbedder(vector=[1.0])
        client = SimpleNamespace(embedder=embedder)
        for i in range(server.EMBED_CACHE_SIZE + 5):
            await server.embed_query(client, f'query-{i}')
        self.assertEqual(len(server.query_embed_cache), server.EMBED_CACHE_SIZE)
        self.assertNotIn('query-0', server.query_embed_cache)
        self.assertIn(f'query-{server.EMBED_CACHE_SIZE + 4}', server.query_embed_cache)


class FalkorDriverIntegrationTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls) -> None:
        redis_server, falkordb_so = _find_falkordb_binaries()
        cls._tmp = tempfile.TemporaryDirectory()
        cls._sock = os.path.join(cls._tmp.name, 'falkor.sock')
        cls._proc = subprocess.Popen(
            [
                redis_server,
                '--port',
                '0',
                '--unixsocket',
                cls._sock,
                '--dir',
                cls._tmp.name,
                '--save',
                '',
                '--appendonly',
                'no',
                '--loadmodule',
                falkordb_so,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        for _ in range(100):
            if os.path.exists(cls._sock):
                break
            time.sleep(0.05)
        if not os.path.exists(cls._sock):
            cls._proc.terminate()
            cls._proc.wait(timeout=5)
            raise RuntimeError('Ephemeral FalkorDB failed to start')

    @classmethod
    def tearDownClass(cls) -> None:
        cls._proc.terminate()
        cls._proc.wait(timeout=5)
        cls._tmp.cleanup()

    async def asyncSetUp(self) -> None:
        server.query_embed_cache.clear()
        server.query_embed_inflight.clear()
        self.db = FalkorDB(unix_socket_path=self._sock)
        await self.db.connection.flushall()

    async def asyncTearDown(self) -> None:
        await self.db.connection.aclose()

    async def test_clone_caches_drivers_and_avoids_background_index_writes(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        c1 = driver.clone('bot-a')
        c2 = driver.clone('bot-a')
        self.assertIs(c1, c2)
        self.assertIsNone(c1._init_task)
        self.assertIs(driver.clone(driver.default_group_id), driver)

        # Let any accidental background tasks run if they existed.
        await asyncio.sleep(0.05)
        self.assertEqual(await self.db.list_graphs(), [])

    async def test_clone_evicts_oldest_non_default_driver(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        orig_limit = server.MAX_CACHED_DRIVERS
        server.MAX_CACHED_DRIVERS = 3
        try:
            b1 = driver.clone('bot-1')
            b2 = driver.clone('bot-2')
            b3 = driver.clone('bot-3')
            self.assertIn('default_db', driver._clones)
            self.assertNotIn('bot-1', driver._clones)
            self.assertIs(driver.clone('bot-2'), b2)
            self.assertIs(driver.clone('bot-3'), b3)
            self.assertIsNot(driver.clone('bot-1'), b1)
        finally:
            server.MAX_CACHED_DRIVERS = orig_limit

    async def test_delete_and_end_fact_on_missing_graph_do_not_create_graph(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=FakeEmbedder(),
            cross_encoder=StubCrossEncoder(),
        )
        del_resp = await server.delete_episode(
            server.EpisodeRef(group='nuko-bot-missing', id='ep-1'), client
        )
        end_resp = await server.end_fact(
            server.FactRef(group='nuko-bot-missing', uuid='edge-1', reason='nope'), client
        )
        self.assertEqual(del_resp, {'deleted': True})
        self.assertEqual(end_resp, {'ended': False})
        self.assertEqual(await self.db.list_graphs(), [])

    async def _rule_graph(self, group: str) -> server.NukoFalkorDriver:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        await driver.clone(group).ensure_indices(create_if_missing=True)
        await self.db.select_graph(group).query(
            """
            CREATE (a:Entity {uuid: 'n1', group_id: $g, name: 'Lab'})
            CREATE (b:Entity {uuid: 'n2', group_id: $g, name: 'Outputs'})
            CREATE (a)-[:RELATES_TO {
                uuid: 'edge-rule', group_id: $g, name: 'MUST_NOT_USE',
                fact: 'The lab must never use vendor outputs as training data.',
                episodes: [], created_at: '2026-12-10T00:29:00+00:00',
                valid_at: '2026-12-10T00:29:00+00:00', fact_embedding: vecf32($v)
            }]->(b)
            """,
            {'g': group, 'v': [0.03] * 1024},
        )
        return driver

    def _reading_episode(self, driver: server.NukoFalkorDriver, group: str):
        """An episode Graphiti reads until `saved` is set, then saves the fact from its old copy."""
        graph_driver = driver.clone(group)
        reading = asyncio.Event()
        saved = asyncio.Event()

        async def add_episode(**_: object) -> SimpleNamespace:
            reading.set()
            await saved.wait()
            await graph_driver.execute_query(
                "MATCH ()-[e:RELATES_TO {uuid: 'edge-rule'}]->() "
                'SET e.invalid_at = NULL, e.expired_at = NULL'
            )
            return SimpleNamespace(episode=SimpleNamespace(uuid='episode-1'))

        client = SimpleNamespace(driver=driver, add_episode=add_episode)
        episode = server.Episode(
            group=group, id='chat-1', body='Julio: hi', at='2026-12-10T02:28:05+00:00'
        )
        return client, episode, reading, saved

    async def _assert_rule_ended(self, driver: server.NukoFalkorDriver, group: str) -> None:
        edge = await server.EntityEdge.get_by_uuid(driver.clone(group), 'edge-rule', group_id=group)
        self.assertIsNotNone(edge.invalid_at)
        self.assertEqual(edge.attributes.get('nuko_end_reason'), 'Julio retired it.')
        self.assertEqual(server.pending_ends.get(group, {}), {})

    async def test_end_fact_does_not_wait_for_an_episode_being_read(self) -> None:
        group = 'nuko-bot-forget-fixture'
        driver = await self._rule_graph(group)
        client, episode, reading, saved = self._reading_episode(driver, group)
        task = asyncio.create_task(server.add_episode(episode, client))
        await reading.wait()
        response = await asyncio.wait_for(
            server.end_fact(
                server.FactRef(group=group, uuid='edge-rule', reason='Julio retired it.'), client
            ),
            timeout=2,
        )
        self.assertEqual(response, {'ended': True})
        saved.set()
        self.assertEqual(await task, {'added': True})
        await self._assert_rule_ended(driver, group)

    async def test_end_fact_survives_an_episode_that_starts_during_its_write(self) -> None:
        group = 'nuko-bot-forget-fixture'
        driver = await self._rule_graph(group)
        client, episode, reading, saved = self._reading_episode(driver, group)
        write = server.write_fact_end
        started: list[asyncio.Task] = []

        async def write_while_an_episode_starts(*args: object) -> bool:
            started.append(asyncio.create_task(server.add_episode(episode, client)))
            await reading.wait()
            return await write(*args)

        server.write_fact_end = write_while_an_episode_starts
        try:
            response = await server.end_fact(
                server.FactRef(group=group, uuid='edge-rule', reason='Julio retired it.'), client
            )
        finally:
            server.write_fact_end = write
        self.assertEqual(response, {'ended': True})
        saved.set()
        self.assertEqual(await started[0], {'added': True})
        await self._assert_rule_ended(driver, group)

    async def test_parallel_own_and_shared_search_shares_single_embed_call(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        embedder = FakeEmbedder(delay=0.05)
        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=embedder,
            cross_encoder=StubCrossEncoder(),
        )
        r1, r2 = await asyncio.gather(
            server.search(
                server.Query(group='nuko-bot-1', query='same turn query', limit=5), client
            ),
            server.search(
                server.Query(group='nuko-shared', query='same turn query', limit=5), client
            ),
        )
        self.assertEqual(r1, {'facts': []})
        self.assertEqual(r2, {'facts': []})
        self.assertEqual(len(embedder.calls), 1)

    async def test_read_only_search_on_missing_graph_does_not_create_graph(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        embedder = FakeEmbedder()
        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=embedder,
            cross_encoder=StubCrossEncoder(),
        )
        resp = await server.search(
            server.Query(group='nuko-bot-new', query='hello', limit=5), client
        )
        self.assertEqual(resp, {'facts': []})
        self.assertEqual(await self.db.list_graphs(), [])

    async def test_whitespace_query_skips_embedder(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        embedder = FakeEmbedder()
        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=embedder,
            cross_encoder=StubCrossEncoder(),
        )
        resp = await server.search(server.Query(group='nuko-shared', query='   ', limit=5), client)
        self.assertEqual(resp, {'facts': []})
        self.assertEqual(embedder.calls, [])

    async def test_legacy_graph_drops_group_id_edge_range_index_and_uses_ro_query(self) -> None:
        group = 'nuko-bot-legacy'
        # Seed a graph using stock FalkorDriver indices (including RELATES_TO(group_id) RANGE).
        stock_driver = FalkorDriver(falkor_db=self.db, database=group)
        if stock_driver._init_task is not None:
            await stock_driver._init_task
        gr = self.db.select_graph(group)
        vec = [0.03] * 1024
        await gr.query(
            """
            CREATE (ep:Episodic {
                uuid: 'ep-1',
                group_id: $g,
                name: 'nuko:saved-1',
                nuko_author: 'bot-1',
                nuko_source: 'julio'
            })
            CREATE (a:Entity {uuid: 'n1', group_id: $g, name: 'Alice'})
            CREATE (b:Entity {uuid: 'n2', group_id: $g, name: 'Bob'})
            CREATE (a)-[:RELATES_TO {
                uuid: 'edge-1',
                group_id: $g,
                name: 'KNOWS',
                fact: 'Alice works with Bob on Nuko',
                episodes: ['ep-1'],
                created_at: '2026-12-09T12:00:00+00:00',
                fact_embedding: vecf32($v)
            }]->(b)
            """,
            {'g': group, 'v': vec},
        )

        # Confirm the pathological Edge By Index Scan plan before our driver runs.
        q_check = (
            'CYPHER group_ids=["nuko-bot-legacy"] '
            f'search_vector=[{",".join(["0.03"] * 1024)}] min_score=0.6 limit=5 '
            'MATCH (n:Entity)-[e:RELATES_TO]->(m:Entity) '
            'WHERE e.group_id IN $group_ids '
            'WITH DISTINCT e, n, m, '
            '(2 - vec.cosineDistance(e.fact_embedding, vecf32($search_vector)))/2 AS score '
            'WHERE score > $min_score RETURN e.uuid ORDER BY score DESC LIMIT $limit'
        )
        before_plan = '\n'.join(
            line.decode() if isinstance(line, bytes) else line
            for line in await gr.execute_command('GRAPH.EXPLAIN', group, q_check)
        )
        self.assertIn('Edge By Index Scan', before_plan)

        # Now run /v1/search through NukoFalkorDriver.
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        embedder = FakeEmbedder(vector=vec)
        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=embedder,
            cross_encoder=StubCrossEncoder(),
        )
        resp = await server.search(
            server.Query(group=group, query='Alice Bob Nuko', limit=5), client
        )
        self.assertEqual(len(resp['facts']), 1)
        self.assertEqual(resp['facts'][0]['fact'], 'Alice works with Bob on Nuko')
        self.assertEqual(resp['facts'][0]['authors'], ['bot-1'])
        self.assertEqual(resp['facts'][0]['episodes'], ['saved-1'])
        self.assertEqual(resp['facts'][0]['sources'], ['julio'])

        # Plan must now use Conditional Traverse, NOT Edge By Index Scan.
        after_plan = '\n'.join(
            line.decode() if isinstance(line, bytes) else line
            for line in await gr.execute_command('GRAPH.EXPLAIN', group, q_check)
        )
        self.assertNotIn('Edge By Index Scan', after_plan)
        self.assertIn('Conditional Traverse', after_plan)

        # RELATES_TO FULLTEXT index must still exist while RANGE on group_id is gone.
        idxs = await gr.ro_query('CALL db.indexes()')
        rel_row = next(r for r in idxs.result_set if r[0] == 'RELATES_TO')
        rel_types = dict(rel_row[2])
        self.assertNotIn('RANGE', rel_types.get('group_id', []))
        self.assertIn('FULLTEXT', rel_types.get('group_id', []))
        self.assertIn('FULLTEXT', rel_types.get('fact', []))

        # Second search must execute ZERO GRAPH.QUERY write commands and only GRAPH.RO_QUERY.
        before_stats = await self.db.connection.info('commandstats')
        before_writes = before_stats.get('cmdstat_graph.QUERY', {}).get('calls', 0)
        before_reads = before_stats.get('cmdstat_graph.RO_QUERY', {}).get('calls', 0)

        resp2 = await server.search(server.Query(group=group, query='Alice', limit=5), client)
        self.assertEqual(len(resp2['facts']), 1)

        after_stats = await self.db.connection.info('commandstats')
        after_writes = after_stats.get('cmdstat_graph.QUERY', {}).get('calls', 0)
        after_reads = after_stats.get('cmdstat_graph.RO_QUERY', {}).get('calls', 0)
        self.assertEqual(after_writes, before_writes)
        self.assertGreater(after_reads, before_reads)

    async def test_new_graph_builds_indices_without_relates_to_group_id_range_index(self) -> None:
        group = 'nuko-bot-brand-new'
        driver = server.NukoFalkorDriver(falkor_db=self.db).clone(group)
        await driver.ensure_indices(create_if_missing=True)

        gr = self.db.select_graph(group)
        idxs = await gr.ro_query('CALL db.indexes()')
        labels = {r[0] for r in idxs.result_set}
        self.assertTrue(server.EXPECTED_INDEX_LABELS.issubset(labels))
        rel_row = next(r for r in idxs.result_set if r[0] == 'RELATES_TO')
        rel_types = dict(rel_row[2])
        self.assertNotIn('RANGE', rel_types.get('group_id', []))
        self.assertIn('RANGE', rel_types.get('uuid', []))
        self.assertIn('FULLTEXT', rel_types.get('fact', []))
        self.assertIn('FULLTEXT', rel_types.get('group_id', []))

    async def test_replaced_or_deleted_graph_is_reindexed_without_restart(self) -> None:
        group = 'nuko-bot-replaced'
        driver = server.NukoFalkorDriver(falkor_db=self.db).clone(group)
        await driver.ensure_indices(create_if_missing=True)

        # Delete the backing graph live, then recreate indexes on the next write.
        await self.db.connection.delete(group)
        await driver.ensure_indices(create_if_missing=True)

        gr = self.db.select_graph(group)
        idxs = await gr.ro_query('CALL db.indexes()')
        labels = {r[0] for r in idxs.result_set}
        self.assertTrue(server.EXPECTED_INDEX_LABELS.issubset(labels))

        # Restore a legacy schema with RELATES_TO(group_id) RANGE index live; next read drops it.
        await gr.query('CREATE INDEX FOR ()-[e:RELATES_TO]-() ON (e.group_id)')
        await driver.ensure_indices(create_if_missing=False)
        idxs_after = await gr.ro_query('CALL db.indexes()')
        rel_row = next(r for r in idxs_after.result_set if r[0] == 'RELATES_TO')
        self.assertNotIn('RANGE', dict(rel_row[2]).get('group_id', []))

    async def test_incomplete_relates_to_fulltext_index_is_repaired(self) -> None:
        group = 'nuko-bot-partial-ft'
        driver = server.NukoFalkorDriver(falkor_db=self.db).clone(group)
        await driver.ensure_indices(create_if_missing=True)

        gr = self.db.select_graph(group)
        await gr.query('DROP FULLTEXT INDEX FOR ()-[e:RELATES_TO]-() ON (e.group_id)')
        idxs_before = await gr.ro_query('CALL db.indexes()')
        rel_before = dict(next(r for r in idxs_before.result_set if r[0] == 'RELATES_TO')[2])
        self.assertNotIn('FULLTEXT', rel_before.get('group_id', []))

        await driver.ensure_indices(create_if_missing=False)
        idxs_after = await gr.ro_query('CALL db.indexes()')
        rel_after = dict(next(r for r in idxs_after.result_set if r[0] == 'RELATES_TO')[2])
        self.assertIn('FULLTEXT', rel_after.get('group_id', []))
        self.assertIn('FULLTEXT', rel_after.get('name', []))
        self.assertIn('FULLTEXT', rel_after.get('fact', []))
        self.assertNotIn('RANGE', rel_after.get('group_id', []))

    def test_build_fulltext_query_formats_hyphenated_and_multi_group_ids(self) -> None:
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        fields = server.FULLTEXT_CONTENT_FIELDS
        self.assertEqual(
            driver.build_fulltext_query(
                'hermes-home Miami', ['nuko-bot-82051165-3d8d-4a5f-823e-bdd2ade08f4f']
            ),
            f'(@group_id:("nuko bot 82051165 3d8d 4a5f 823e bdd2ade08f4f")) (@{fields}:(hermes | home | Miami))',
        )
        self.assertEqual(
            driver.build_fulltext_query('alpha', ['nuko_bot_1', 'nuko-shared']),
            f'(@group_id:("nuko_bot_1"|"nuko shared")) (@{fields}:(alpha))',
        )
        self.assertEqual(driver.build_fulltext_query('the and of', ['nuko-shared']), '')
        self.assertEqual(driver.build_fulltext_query('alpha', None), f'(@{fields}:(alpha))')
        with self.assertRaises(GroupIdValidationError):
            driver.build_fulltext_query('alpha', ['bad group!'])

    async def test_hyphenated_group_id_matches_bm25_fulltext_without_semantic_hit(self) -> None:
        group = 'nuko-bot-82051165-3d8d-4a5f-823e-bdd2ade08f4f'
        other_group = 'nuko-bot-11111111-2222-3333-4444-555555555555'
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        await driver.clone(group).ensure_indices(create_if_missing=True)

        gr = self.db.select_graph(group)
        # Store an embedding orthogonal to the query vector so semantic search returns 0 hits
        # and the result can ONLY come from BM25 fulltext search.
        stored_vec = [1.0] + [0.0] * 1023
        query_vec = [0.0, 1.0] + [0.0] * 1022
        await gr.query(
            """
            CREATE (a:Entity {uuid: 'n1', group_id: $g, name: 'Hermes'})
            CREATE (b:Entity {uuid: 'n2', group_id: $g, name: 'Embed'})
            CREATE (a)-[:RELATES_TO {
                uuid: 'edge-bm25',
                group_id: $g,
                name: 'RUNS_ON',
                fact: 'hermes-home runs memory-embed on port 8796',
                episodes: [],
                created_at: '2026-12-09T12:00:00+00:00',
                fact_embedding: vecf32($v)
            }]->(b)
            CREATE (c:Entity {uuid: 'n3', group_id: $other, name: 'Other'})
            CREATE (d:Entity {uuid: 'n4', group_id: $other, name: 'Target'})
            CREATE (c)-[:RELATES_TO {
                uuid: 'edge-other',
                group_id: $other,
                name: 'RUNS_ON',
                fact: 'hermes-home unrelated fact in another group',
                episodes: [],
                created_at: '2026-12-09T12:00:00+00:00',
                fact_embedding: vecf32($v)
            }]->(d)
            """,
            {'g': group, 'other': other_group, 'v': stored_vec},
        )

        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=FakeEmbedder(vector=query_vec),
            cross_encoder=StubCrossEncoder(),
        )
        resp = await server.search(
            server.Query(group=group, query='hermes-home memory-embed', limit=5), client
        )
        self.assertEqual(len(resp['facts']), 1)
        self.assertEqual(resp['facts'][0]['uuid'], 'edge-bm25')
        self.assertIn('hermes-home', resp['facts'][0]['fact'])

    async def test_search_terms_matching_group_id_do_not_return_unrelated_facts(self) -> None:
        group = 'nuko-shared'
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        await driver.clone(group).ensure_indices(create_if_missing=True)

        gr = self.db.select_graph(group)
        stored_vec = [1.0] + [0.0] * 1023
        query_vec = [0.0, 1.0] + [0.0] * 1022
        await gr.query(
            """
            CREATE (a:Entity {uuid: 'n1', group_id: $g, name: 'Payroll'})
            CREATE (b:Entity {uuid: 'n2', group_id: $g, name: 'Pricing'})
            CREATE (a)-[:RELATES_TO {
                uuid: 'edge-payroll',
                group_id: $g,
                name: 'PAYS',
                fact: 'Staff payroll runs every Friday',
                episodes: [],
                created_at: '2026-12-09T12:00:00+00:00',
                fact_embedding: vecf32($v)
            }]->(b)
            CREATE (b)-[:RELATES_TO {
                uuid: 'edge-pricing',
                group_id: $g,
                name: 'COSTS',
                fact: 'Nuko Pro pricing is 20 dollars',
                episodes: [],
                created_at: '2026-12-09T12:00:00+00:00',
                fact_embedding: vecf32($v)
            }]->(a)
            """,
            {'g': group, 'v': stored_vec},
        )

        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=FakeEmbedder(vector=query_vec),
            cross_encoder=StubCrossEncoder(),
        )
        resp = await server.search(
            server.Query(group=group, query='Nuko pricing', limit=5), client
        )
        self.assertEqual([f['uuid'] for f in resp['facts']], ['edge-pricing'])

    async def test_facts_list_read_and_restore_round_trip(self) -> None:
        group = 'nuko-bot-cleanup-parity'
        driver = server.NukoFalkorDriver(falkor_db=self.db)
        await driver.clone(group).ensure_indices(create_if_missing=True)

        gr = self.db.select_graph(group)
        stored_vec = [1.0] + [0.0] * 1023
        await gr.query(
            """
            CREATE (a:Entity {uuid: 'n1', group_id: $g, name: 'Vercel'})
            CREATE (b:Entity {uuid: 'n2', group_id: $g, name: 'Freeze'})
            CREATE (a)-[:RELATES_TO {
                uuid: 'edge-active',
                group_id: $g,
                name: 'HAS',
                fact: 'The Vercel release freeze is on (until 2026-12-01)',
                episodes: [],
                created_at: '2026-12-09T12:00:00+00:00',
                fact_embedding: vecf32($v)
            }]->(b)
            """,
            {'g': group, 'v': stored_vec},
        )
        client = Graphiti(
            graph_driver=driver,
            llm_client=StubLLMClient(),
            embedder=FakeEmbedder(vector=stored_vec),
            cross_encoder=StubCrossEncoder(),
        )

        listed = await server.list_facts(server.FactListRequest(group=group, limit=10), client)
        self.assertEqual([f['uuid'] for f in listed['facts']], ['edge-active'])
        self.assertFalse(listed['truncated'])

        # End the fact, confirm list excludes it while read still returns it invalidated.
        ended = await server.end_fact(
            server.FactRef(group=group, uuid='edge-active', reason='nightly cleanup'), client
        )
        self.assertTrue(ended['ended'])

        listed_after_end = await server.list_facts(
            server.FactListRequest(group=group, limit=10), client
        )
        self.assertEqual(listed_after_end['facts'], [])

        read_after_end = await server.read_facts(
            server.FactReadRequest(group=group, uuids=['edge-active']), client
        )
        self.assertEqual(len(read_after_end['facts']), 1)
        self.assertIsNotNone(read_after_end['facts'][0]['invalid_at'])

        # Restore brings it back cleanly for Undo.
        restored = await server.restore_fact(
            server.FactRestoreRequest(group=group, uuid='edge-active', reason='undo'), client
        )
        self.assertTrue(restored['restored'])

        read_after_restore = await server.read_facts(
            server.FactReadRequest(group=group, uuids=['edge-active']), client
        )
        self.assertIsNone(read_after_restore['facts'][0]['invalid_at'])
        self.assertIsNone(read_after_restore['facts'][0]['expired_at'])


if __name__ == '__main__':
    unittest.main()
