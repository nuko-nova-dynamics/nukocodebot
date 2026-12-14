#!/usr/bin/env python3
"""Local OpenAI-compatible embeddings for the Nico / Nuko memory stack.

Graphiti, Honcho, and Hindsight all call POST /v1/embeddings here. One model, one place:
changing it means re-embedding all backends.

Model: intfloat/multilingual-e5-large (1024 dims, ~100 languages) via fastembed/ONNX.
E5 expects a prefix; memory recall matches short facts against short questions, so
every text gets the symmetric "query: " prefix, as the model card recommends.

Requests are admitted asynchronously on the event loop so queued ingest batches never
exhaust Starlette's worker thread pool. Turn-time queries (1..QUERY_MAX_TEXTS inputs)
preempt multi-text ingest batches between small ingest slices, and identical concurrent
single-text queries coalesce via a single-flight LRU cache so parallel engines on the
same turn compute the vector once.
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import os
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, Header, HTTPException
from fastembed import TextEmbedding
from pydantic import BaseModel

MODEL_ID = os.getenv('MEMORY_EMBED_MODEL', 'intfloat/multilingual-e5-large')
PREFIX = os.getenv('MEMORY_EMBED_PREFIX', 'query: ')
DIMENSIONS = int(os.getenv('MEMORY_EMBED_DIMENSIONS', '1024'))
API_KEY = os.getenv('MEMORY_EMBED_API_KEY', '')
MAX_INPUTS = max(1, int(os.getenv('MEMORY_EMBED_MAX_INPUTS', '512')))
MAX_CHARS = max(1, int(os.getenv('MEMORY_EMBED_MAX_CHARS', '2000000')))
THREADS = max(1, int(os.getenv('MEMORY_EMBED_THREADS', '8')))
SLICE = max(1, int(os.getenv('MEMORY_EMBED_SLICE', '4')))
QUERY_MAX_TEXTS = max(1, int(os.getenv('MEMORY_EMBED_QUERY_MAX_TEXTS', '1')))
CACHE_SIZE = max(0, int(os.getenv('MEMORY_EMBED_CACHE_SIZE', '256')))
CACHE_DIR = os.getenv('MEMORY_EMBED_CACHE', '/opt/data/memory-embed/models')


class _AsyncPriorityLock:
    """Async exclusive lock where priority=True callers preempt queued priority=False callers."""

    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._cond: asyncio.Condition | None = None
        self._busy = False
        self._waiting_priority = 0

    def _get_cond(self) -> asyncio.Condition:
        loop = asyncio.get_running_loop()
        if self._cond is None or self._loop is not loop:
            self._loop = loop
            self._cond = asyncio.Condition()
            self._busy = False
            self._waiting_priority = 0
        return self._cond

    @asynccontextmanager
    async def acquire(self, *, priority: bool):
        cond = self._get_cond()
        async with cond:
            if priority:
                self._waiting_priority += 1
                try:
                    while self._busy:
                        await cond.wait()
                    self._busy = True
                finally:
                    self._waiting_priority -= 1
            else:
                while self._busy or self._waiting_priority > 0:
                    await cond.wait()
                self._busy = True
        try:
            yield
        finally:
            async with cond:
                self._busy = False
                cond.notify_all()


_model: TextEmbedding | None = None
_model_init_lock = threading.Lock()
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='memory-embed')
_lock = _AsyncPriorityLock()  # one ONNX session; serialize asynchronously while prioritizing queries
_query_cache: OrderedDict[str, np.ndarray] = OrderedDict()
_query_inflight: dict[str, asyncio.Task[np.ndarray]] = {}


def _get_model() -> TextEmbedding:
    global _model
    if _model is None:
        with _model_init_lock:
            if _model is None:
                _model = TextEmbedding(model_name=MODEL_ID, cache_dir=CACHE_DIR, threads=THREADS)
    return _model


def _consume_task_exception(task: asyncio.Task[np.ndarray]) -> None:
    if not task.cancelled():
        task.exception()


def _embed_sync(model: TextEmbedding, batch: list[str]) -> list[np.ndarray]:
    return [_normalize(v) for v in model.embed(batch, batch_size=len(batch))]


@asynccontextmanager
async def lifespan(_: FastAPI):
    await asyncio.get_running_loop().run_in_executor(_executor, _get_model)
    yield
    _query_cache.clear()
    pending = list(_query_inflight.values())
    _query_inflight.clear()
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)


app = FastAPI(title='Nico memory embeddings', version='1.1.0', lifespan=lifespan)


class EmbeddingsRequest(BaseModel):
    input: str | list[str]
    model: str | None = None
    dimensions: int | None = None
    encoding_format: str | None = 'float'


def _normalize(vector: np.ndarray) -> np.ndarray:
    arr = np.asarray(vector, dtype=np.float32)
    norm = float(np.linalg.norm(arr))
    return arr / norm if norm else arr


def _encode(vector: np.ndarray, encoding_format: str | None) -> list[float] | str:
    if encoding_format == 'base64':
        return base64.b64encode(vector.astype('<f4').tobytes()).decode('ascii')
    return vector.tolist()


def _check_auth(authorization: str | None) -> None:
    if API_KEY and not hmac.compare_digest(
        (authorization or '').encode('utf-8'), f'Bearer {API_KEY}'.encode('utf-8')
    ):
        raise HTTPException(status_code=401, detail={'error': 'unauthorized'})


async def _embed_single(prefixed_text: str) -> np.ndarray:
    if CACHE_SIZE > 0:
        cached = _query_cache.get(prefixed_text)
        if cached is not None:
            _query_cache.move_to_end(prefixed_text)
            return cached

    task = _query_inflight.get(prefixed_text)
    if task is None:
        loop = asyncio.get_running_loop()

        async def _compute() -> np.ndarray:
            try:
                model = _get_model()
                async with _lock.acquire(priority=True):
                    vectors = await loop.run_in_executor(_executor, _embed_sync, model, [prefixed_text])
                vector = vectors[0]
                if CACHE_SIZE > 0:
                    _query_cache[prefixed_text] = vector
                    _query_cache.move_to_end(prefixed_text)
                    while len(_query_cache) > CACHE_SIZE:
                        _query_cache.popitem(last=False)
                return vector
            finally:
                if _query_inflight.get(prefixed_text) is task:
                    _query_inflight.pop(prefixed_text, None)

        task = asyncio.create_task(_compute())
        task.add_done_callback(_consume_task_exception)
        _query_inflight[prefixed_text] = task

    return await asyncio.shield(task)


@app.get('/health')
async def health() -> dict:
    return {'ok': True, 'model': MODEL_ID, 'dimensions': DIMENSIONS}


@app.get('/v1/models')
async def models(authorization: str | None = Header(default=None)) -> dict:
    _check_auth(authorization)
    return {
        'object': 'list',
        'data': [{'id': MODEL_ID, 'object': 'model', 'created': 0, 'owned_by': 'local'}],
    }


@app.post('/v1/embeddings')
async def embeddings(
    req: EmbeddingsRequest, authorization: str | None = Header(default=None)
) -> dict:
    _check_auth(authorization)
    # The OpenAI Python SDK asks for base64 by default and decodes float32 LE itself.
    if req.encoding_format not in (None, 'float', 'base64'):
        raise HTTPException(
            status_code=400, detail={'error': 'encoding_format must be float or base64'}
        )
    if req.dimensions not in (None, DIMENSIONS):
        raise HTTPException(status_code=400, detail={'error': f'model emits {DIMENSIONS} dimensions'})
    texts = [req.input] if isinstance(req.input, str) else list(req.input)
    if not texts or len(texts) > MAX_INPUTS:
        raise HTTPException(status_code=413, detail={'error': f'1..{MAX_INPUTS} inputs per request'})
    if sum(len(t) for t in texts) > MAX_CHARS:
        raise HTTPException(status_code=413, detail={'error': 'input too large'})
    started = time.time()
    prefixed = [PREFIX + (t or ' ') for t in texts]
    if len(prefixed) == 1:
        vectors = [await _embed_single(prefixed[0])]
    else:
        loop = asyncio.get_running_loop()
        model = _get_model()
        priority = len(prefixed) <= QUERY_MAX_TEXTS
        vectors: list[np.ndarray] = []
        # Take the lock per small slice so a large ingest yields between slices to waiting queries.
        for i in range(0, len(prefixed), SLICE):
            batch = prefixed[i : i + SLICE]
            async with _lock.acquire(priority=priority):
                vectors.extend(await loop.run_in_executor(_executor, _embed_sync, model, batch))
    tokens = max(1, sum(len(t) for t in texts) // 4)
    return {
        'object': 'list',
        'model': MODEL_ID,
        'data': [
            {
                'object': 'embedding',
                'index': i,
                'embedding': _encode(v, req.encoding_format),
            }
            for i, v in enumerate(vectors)
        ],
        'usage': {'prompt_tokens': tokens, 'total_tokens': tokens},
        'latency_ms': int((time.time() - started) * 1000),
    }
