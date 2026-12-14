import asyncio
import importlib.util
import threading
import time
import unittest
from pathlib import Path

import httpx
import numpy as np

SERVER_PATH = Path(__file__).with_name('server.py')
SPEC = importlib.util.spec_from_file_location('nuko_memory_embed_server', SERVER_PATH)
assert SPEC is not None and SPEC.loader is not None
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


class FakeTextEmbedding:
    def __init__(self, delay_per_item: float = 0.01, fail: bool = False) -> None:
        self.delay_per_item = delay_per_item
        self.fail = fail
        self.calls: list[list[str]] = []
        self.first_slice_started = threading.Event()
        self._lock = threading.Lock()

    def embed(self, texts: list[str], batch_size: int = 1):
        with self._lock:
            self.calls.append(list(texts))
            if len(texts) > 1:
                self.first_slice_started.set()
        if self.delay_per_item > 0:
            time.sleep(self.delay_per_item * len(texts))
        if self.fail:
            raise RuntimeError('onnx error')
        return [np.array([3.0, 4.0], dtype=np.float32) for _ in texts]


class MemoryEmbedServerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._orig_model = server._model
        self._orig_slice = server.SLICE
        self._orig_cache_size = server.CACHE_SIZE
        self._orig_dims = server.DIMENSIONS
        self._orig_api_key = server.API_KEY
        server._query_cache.clear()
        server._query_inflight.clear()
        server.DIMENSIONS = 2
        server.API_KEY = ''

    def tearDown(self) -> None:
        server._model = self._orig_model
        server.SLICE = self._orig_slice
        server.CACHE_SIZE = self._orig_cache_size
        server.DIMENSIONS = self._orig_dims
        server.API_KEY = self._orig_api_key
        server._query_cache.clear()
        server._query_inflight.clear()

    async def test_single_text_query_preempts_queued_ingest_slices(self) -> None:
        fake = FakeTextEmbedding(delay_per_item=0.025)
        server._model = fake
        server.SLICE = 4

        ingest_task = asyncio.create_task(
            server.embeddings(server.EmbeddingsRequest(input=[f'fact-{i}' for i in range(16)]))
        )
        await asyncio.to_thread(fake.first_slice_started.wait, 2.0)

        # Query arrives during slice 1 of 4; it must preempt slices 2..4.
        q_resp = await server.embeddings(server.EmbeddingsRequest(input='turn query'))
        self.assertEqual(len(q_resp['data']), 1)
        self.assertAlmostEqual(q_resp['data'][0]['embedding'][0], 0.6, places=5)
        self.assertAlmostEqual(q_resp['data'][0]['embedding'][1], 0.8, places=5)
        self.assertFalse(ingest_task.done())

        ing_resp = await ingest_task
        self.assertEqual(len(ing_resp['data']), 16)
        self.assertEqual(len(fake.calls), 5)
        self.assertEqual(len(fake.calls[0]), 4)
        self.assertEqual(fake.calls[1], [server.PREFIX + 'turn query'])

    async def test_http_recall_preempts_over_40_concurrent_ingest_requests(self) -> None:
        fake = FakeTextEmbedding(delay_per_item=0.005)
        server._model = fake
        server.SLICE = 4

        transport = httpx.ASGITransport(app=server.app)
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            ingest_tasks = [
                asyncio.create_task(
                    client.post(
                        '/v1/embeddings',
                        json={'input': [f'batch-{b}-item-{i}' for i in range(2)]},
                    )
                )
                for b in range(45)
            ]
            await asyncio.to_thread(fake.first_slice_started.wait, 2.0)
            # Let all 45 ingest requests enter the event loop before recall arrives.
            await asyncio.sleep(0.01)

            recall_resp = await client.post('/v1/embeddings', json={'input': 'urgent recall'})
            self.assertEqual(recall_resp.status_code, 200)
            # Recall must run right after the in-progress slice, not behind all 45 ingest batches.
            query_idx = fake.calls.index([server.PREFIX + 'urgent recall'])
            self.assertLessEqual(query_idx, 2)

            ingest_resps = await asyncio.gather(*ingest_tasks)
            self.assertTrue(all(r.status_code == 200 for r in ingest_resps))

    async def test_concurrent_identical_queries_coalesce_and_share_cache_across_formats(self) -> None:
        fake = FakeTextEmbedding(delay_per_item=0.05)
        server._model = fake

        results = await asyncio.gather(
            server.embeddings(
                server.EmbeddingsRequest(input='same turn query', encoding_format='float')
            ),
            server.embeddings(
                server.EmbeddingsRequest(input='same turn query', encoding_format='base64')
            ),
            server.embeddings(
                server.EmbeddingsRequest(input='same turn query', encoding_format='float')
            ),
            server.embeddings(
                server.EmbeddingsRequest(input='same turn query', encoding_format='base64')
            ),
        )
        self.assertEqual(len(results), 4)
        self.assertEqual(len(fake.calls), 1)

        cached = await server.embeddings(server.EmbeddingsRequest(input='same turn query'))
        self.assertEqual(len(fake.calls), 1)
        self.assertAlmostEqual(cached['data'][0]['embedding'][0], 0.6, places=5)

    async def test_cancelling_first_waiter_does_not_cancel_second(self) -> None:
        fake = FakeTextEmbedding(delay_per_item=0.08)
        server._model = fake

        t1 = asyncio.create_task(server.embeddings(server.EmbeddingsRequest(input='shared')))
        t2 = asyncio.create_task(server.embeddings(server.EmbeddingsRequest(input='shared')))
        await asyncio.sleep(0.01)
        t1.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await t1
        resp = await t2
        self.assertAlmostEqual(resp['data'][0]['embedding'][0], 0.6, places=5)
        self.assertEqual(len(fake.calls), 1)

    async def test_errors_are_not_cached_and_wake_waiters(self) -> None:
        fake = FakeTextEmbedding(delay_per_item=0.04, fail=True)
        server._model = fake

        results = await asyncio.gather(
            server.embeddings(server.EmbeddingsRequest(input='flaky query')),
            server.embeddings(server.EmbeddingsRequest(input='flaky query')),
            return_exceptions=True,
        )
        self.assertTrue(all(isinstance(r, RuntimeError) for r in results))
        self.assertEqual(len(server._query_cache), 0)
        self.assertEqual(len(server._query_inflight), 0)

        fake.fail = False
        ok = await server.embeddings(server.EmbeddingsRequest(input='flaky query'))
        self.assertAlmostEqual(ok['data'][0]['embedding'][0], 0.6, places=5)

    async def test_non_ascii_bearer_token_returns_401(self) -> None:
        server.API_KEY = 'secret-key'
        with self.assertRaises(server.HTTPException) as ctx:
            server._check_auth('Bearer café')
        self.assertEqual(ctx.exception.status_code, 401)

    async def test_lru_cache_evicts_oldest_entries(self) -> None:
        fake = FakeTextEmbedding(delay_per_item=0.0)
        server._model = fake
        server.CACHE_SIZE = 3
        for i in range(5):
            await server.embeddings(server.EmbeddingsRequest(input=f'q-{i}'))
        self.assertEqual(len(server._query_cache), 3)
        self.assertNotIn(server.PREFIX + 'q-0', server._query_cache)
        self.assertIn(server.PREFIX + 'q-4', server._query_cache)


if __name__ == '__main__':
    unittest.main()
