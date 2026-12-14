"""Nuko's Graphiti service: graphiti-core over FalkorDB, for one trusted caller on loopback.

Graphiti's own REST server is a reference implementation without authentication, and it queues
episodes in memory. This one requires a bearer key, adds each episode before it answers, and skips
an episode it already holds, so a caller can resend after a timeout or restart. It also removes an
episode by the caller's id, for a Bot's Undo, and ends a fact a Bot says is no longer true.
"""

import asyncio
import hmac
import json
import os
import re
from collections import OrderedDict, defaultdict
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from falkordb.asyncio import FalkorDB
from fastapi import Depends, FastAPI, Header, HTTPException
from graphiti_core import Graphiti
from graphiti_core.cross_encoder.openai_reranker_client import OpenAIRerankerClient
from graphiti_core.driver.falkordb import STOPWORDS
from graphiti_core.driver.falkordb.fulltext import sanitize_falkor_fulltext_query
from graphiti_core.driver.falkordb_driver import FalkorDriver
from graphiti_core.edges import EntityEdge
from graphiti_core.embedder.openai import OpenAIEmbedder, OpenAIEmbedderConfig
from graphiti_core.errors import EdgeNotFoundError
from graphiti_core.graph_queries import get_fulltext_indices, get_range_indices
from graphiti_core.helpers import validate_group_ids
from graphiti_core.llm_client.config import LLMConfig
from graphiti_core.llm_client.openai_client import OpenAIClient
from graphiti_core.nodes import EpisodeType
from graphiti_core.search.search_config_recipes import EDGE_HYBRID_SEARCH_RRF
from pydantic import AwareDatetime, BaseModel, Field

GROUP = r'^[A-Za-z0-9_-]{1,100}$'
MAX_CACHED_DRIVERS = 512
EMBED_CACHE_SIZE = 64

# Every group lives in its own FalkorDB graph, so RELATES_TO(group_id) has cardinality 1.
# Keeping a range index on it makes FalkorDB plan edge similarity and invalidation queries
# as an O(|Entity| * |RELATES_TO|) nested-loop Edge By Index Scan instead of a traversal.
RELATES_TO_RANGE_INDEX_WITHOUT_GROUP_ID = (
    'CREATE INDEX FOR ()-[e:RELATES_TO]-() '
    'ON (e.uuid, e.name, e.created_at, e.expired_at, e.valid_at, e.invalid_at)'
)
DROP_RELATES_TO_GROUP_ID_RANGE_INDEX = 'DROP INDEX FOR ()-[e:RELATES_TO]-() ON (e.group_id)'
RELATES_TO_FULLTEXT_FIELDS = ('name', 'fact', 'group_id')
FULLTEXT_CONTENT_FIELDS = 'name|fact|summary|content|source|source_description'
EXPECTED_INDEX_LABELS = frozenset(
    {
        'Community',
        'Entity',
        'Episodic',
        'Saga',
        'HAS_EPISODE',
        'HAS_MEMBER',
        'MENTIONS',
        'NEXT_EPISODE',
        'RELATES_TO',
    }
)


def _strip_nul_bytes(value: Any) -> Any:
    if isinstance(value, str):
        return value.replace('\x00', '')
    if isinstance(value, dict):
        return {key: _strip_nul_bytes(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_strip_nul_bytes(item) for item in value]
    if isinstance(value, tuple):
        return tuple(_strip_nul_bytes(item) for item in value)
    return value


class NukoFalkorDriver(FalkorDriver):
    """FalkorDriver tuned for per-group graphs: cached clones, read-only queries, and no
    pathological RELATES_TO(group_id) range index.
    """

    def __init__(
        self,
        falkor_db: FalkorDB,
        database: str = 'default_db',
        *,
        _clones: OrderedDict[str, 'NukoFalkorDriver'] | None = None,
        _index_locks: defaultdict[str, asyncio.Lock] | None = None,
    ):
        super().__init__(falkor_db=falkor_db, database=database)
        # Cancel FalkorDriver.__init__'s fire-and-forget index build; we verify and build
        # indexes via ensure_indices() instead of running ~15 write queries on every clone().
        if self._init_task is not None:
            self._init_task.cancel()
            self._init_task = None
        self._clones: OrderedDict[str, NukoFalkorDriver] = (
            _clones if _clones is not None else OrderedDict()
        )
        self._clones[database] = self
        self._index_locks: defaultdict[str, asyncio.Lock] = (
            _index_locks if _index_locks is not None else defaultdict(asyncio.Lock)
        )

    def clone(self, database: str) -> 'NukoFalkorDriver':
        target = 'default_db' if database == self.default_group_id else database
        if target == self._database:
            return self
        cached = self._clones.get(target)
        if cached is not None:
            self._clones.move_to_end(target)
            return cached
        cloned = NukoFalkorDriver(
            falkor_db=self.client,
            database=target,
            _clones=self._clones,
            _index_locks=self._index_locks,
        )
        while len(self._clones) > MAX_CACHED_DRIVERS:
            oldest_key = next((key for key in self._clones if key != 'default_db'), None)
            if oldest_key is None:
                break
            self._clones.pop(oldest_key, None)
        return cloned

    def build_fulltext_query(
        self, query: str, group_ids: list[str] | None = None, max_query_length: int = 128
    ) -> str:
        """Build a FalkorDB RediSearch query that matches hyphenated group IDs.

        graphiti-core's build_falkor_fulltext_query escapes hyphens inside quotes
        (@group_id:"nuko\\-bot\\-..."), which returns 0 hits in FalkorDB because RediSearch
        tokenizes hyphens into separate words when indexing. Replacing separators with spaces
        matches the indexed token sequence as an exact phrase while keeping group isolation.
        """
        validate_group_ids(group_ids)

        group_filter = ''
        if group_ids:
            sanitized_groups = [sanitize_falkor_fulltext_query(gid) for gid in group_ids]
            if all(sanitized_groups):
                phrases = [f'"{gid}"' for gid in sanitized_groups]
                group_filter = f'(@group_id:({"|".join(phrases)}))'

        filtered_words = [
            word
            for word in sanitize_falkor_fulltext_query(query).split()
            if word.lower() not in STOPWORDS
        ]
        if not filtered_words:
            return ''

        sanitized_query = ' | '.join(filtered_words)
        if len(sanitized_query.split(' ')) + len(group_ids or []) >= max_query_length:
            return ''

        scoped_query = f'(@{FULLTEXT_CONTENT_FIELDS}:({sanitized_query}))'
        return f'{group_filter} {scoped_query}' if group_filter else scoped_query

    async def execute_query(self, cypher_query_, **kwargs: Any):
        read_only = kwargs.pop('routing_', None) == 'r'
        if not read_only:
            return await super().execute_query(cypher_query_, **kwargs)
        graph = self._get_graph(self._database)
        params = _strip_nul_bytes(self.convert_datetimes_to_strings(dict(kwargs)))
        try:
            result = await graph.ro_query(cypher_query_, params)
        except Exception as e:
            msg = str(e)
            if 'Invalid graph operation on empty key' in msg or 'Graph does not exist' in msg:
                return [], [], None
            raise
        header = [h[1] for h in result.header]
        records = [
            {field_name: row[i] if i < len(row) else None for i, field_name in enumerate(header)}
            for row in result.result_set
        ]
        return records, header, None

    async def _drop_edge_group_id_range_index(self) -> None:
        graph = self._get_graph(self._database)
        try:
            await graph.query(DROP_RELATES_TO_GROUP_ID_RANGE_INDEX)
        except Exception as e:
            if 'no such index' not in str(e).lower():
                raise

    @staticmethod
    def _inspect_indexes(records: list[dict[str, Any]]) -> tuple[bool, bool, list[str]]:
        labels = {record.get('label') for record in records}
        rel_types: dict[str, Any] = {}
        for record in records:
            if record.get('label') == 'RELATES_TO' and isinstance(record.get('types'), dict):
                rel_types = record['types']
                break
        has_bad_group_range = 'RANGE' in (rel_types.get('group_id') or ())
        missing_labels = not EXPECTED_INDEX_LABELS.issubset(labels)
        missing_rel_fulltext = [
            field
            for field in RELATES_TO_FULLTEXT_FIELDS
            if 'FULLTEXT' not in (rel_types.get(field) or ())
        ]
        return has_bad_group_range, missing_labels, missing_rel_fulltext

    async def build_indices_and_constraints(self, delete_existing: bool = False):
        if delete_existing:
            await self.delete_all_indexes()
        range_indices = [
            RELATES_TO_RANGE_INDEX_WITHOUT_GROUP_ID
            if 'RELATES_TO' in query and 'e.group_id' in query
            else query
            for query in get_range_indices(self.provider)
        ]
        fulltext_indices = get_fulltext_indices(self.provider)
        # Keep range indexes first; FalkorDB 6.x range lookups fail if fulltext indexes cover a property first.
        for query in range_indices + fulltext_indices:
            await self.execute_query(query)
        await self._drop_edge_group_id_range_index()

    async def ensure_indices(self, *, create_if_missing: bool) -> None:
        # Read-only check (~1 ms) avoids stale readiness if a graph is deleted or restored live.
        records, header, _ = await self.execute_query('CALL db.indexes()', routing_='r')
        if not header and not records:
            if not create_if_missing:
                return
        else:
            has_bad_group_range, missing_labels, missing_rel_fulltext = self._inspect_indexes(
                records
            )
            if not has_bad_group_range and not missing_labels and not missing_rel_fulltext:
                return

        async with self._index_locks[self._database]:
            records, header, _ = await self.execute_query('CALL db.indexes()', routing_='r')
            if not header and not records:
                if not create_if_missing:
                    return
                await self.build_indices_and_constraints()
                return
            has_bad_group_range, missing_labels, missing_rel_fulltext = self._inspect_indexes(
                records
            )
            if has_bad_group_range:
                await self._drop_edge_group_id_range_index()
            if missing_labels:
                await self.build_indices_and_constraints()
            if missing_rel_fulltext:
                # Re-check after build_indices_and_constraints(), and repair any missing
                # RELATES_TO fulltext fields individually (FalkorDB rejects a bulk CREATE
                # FULLTEXT INDEX when any field in the list is already indexed).
                if missing_labels:
                    records, _, _ = await self.execute_query('CALL db.indexes()', routing_='r')
                    _, _, missing_rel_fulltext = self._inspect_indexes(records)
                for field in missing_rel_fulltext:
                    await self.execute_query(
                        f'CREATE FULLTEXT INDEX FOR ()-[e:RELATES_TO]-() ON (e.{field})'
                    )


def env(name: str) -> str:
    value = os.environ.get(name, '').strip()
    if not value:
        raise SystemExit(f'{name} is required.')
    return value


def build_graphiti() -> Graphiti:
    llm = LLMConfig(
        api_key=env('GRAPHITI_LLM_API_KEY'),
        base_url=env('GRAPHITI_LLM_BASE_URL'),
        model=env('GRAPHITI_LLM_MODEL'),
        small_model=os.environ.get('GRAPHITI_LLM_SMALL_MODEL') or env('GRAPHITI_LLM_MODEL'),
    )
    embedder = OpenAIEmbedder(
        OpenAIEmbedderConfig(
            api_key=env('GRAPHITI_EMBEDDER_API_KEY'),
            base_url=env('GRAPHITI_EMBEDDER_BASE_URL'),
            embedding_model=env('GRAPHITI_EMBEDDER_MODEL'),
        )
    )
    falkor = FalkorDB(unix_socket_path=env('GRAPHITI_FALKORDB_SOCKET'))
    return Graphiti(
        graph_driver=NukoFalkorDriver(falkor_db=falkor),
        llm_client=OpenAIClient(llm),
        embedder=embedder,
        # Search uses reciprocal rank fusion, so the reranker is never called.
        cross_encoder=OpenAIRerankerClient(llm),
    )


API_KEY = env('GRAPHITI_API_KEY')
graphiti: Graphiti | None = None
# Graphiti adds one group's episodes one at a time; each group is its own FalkorDB graph.
group_locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
# Groups whose episode Graphiti is reading now, which takes minutes.
reading: set[str] = set()
# Facts a Bot ended while an episode of the group was or may have been read, by uuid: when and why.
# That episode writes them again when it is saved, since it may save such a fact from its earlier copy.
pending_ends: defaultdict[str, dict[str, tuple[datetime, str]]] = defaultdict(dict)
# Each extraction makes several model calls; the rest wait their turn instead of piling up.
extractions = asyncio.Semaphore(int(os.environ.get('GRAPHITI_MAX_EXTRACTIONS') or 2))
# Share query embeddings across parallel own+shared searches for the same turn query.
query_embed_cache: OrderedDict[str, list[float]] = OrderedDict()
query_embed_inflight: dict[str, asyncio.Task[list[float]]] = {}


def _consume_task_exception(task: asyncio.Task[list[float]]) -> None:
    if not task.cancelled():
        task.exception()


async def embed_query(client: Graphiti, text: str) -> list[float]:
    normalized = text.replace('\n', ' ')
    cached = query_embed_cache.get(normalized)
    if cached is not None:
        query_embed_cache.move_to_end(normalized)
        return cached
    task = query_embed_inflight.get(normalized)
    if task is None:

        async def _fetch() -> list[float]:
            try:
                vector = await client.embedder.create(input_data=[normalized])
                query_embed_cache[normalized] = vector
                query_embed_cache.move_to_end(normalized)
                while len(query_embed_cache) > EMBED_CACHE_SIZE:
                    query_embed_cache.popitem(last=False)
                return vector
            finally:
                if query_embed_inflight.get(normalized) is task:
                    query_embed_inflight.pop(normalized, None)

        task = asyncio.create_task(_fetch())
        task.add_done_callback(_consume_task_exception)
        query_embed_inflight[normalized] = task
    return await asyncio.shield(task)


@asynccontextmanager
async def lifespan(_: FastAPI):
    global graphiti
    graphiti = build_graphiti()
    await graphiti.build_indices_and_constraints()
    yield
    query_embed_cache.clear()
    pending = list(query_embed_inflight.values())
    query_embed_inflight.clear()
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    await graphiti.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def authorize(authorization: Annotated[str | None, Header()] = None) -> Graphiti:
    if not hmac.compare_digest(authorization or '', f'Bearer {API_KEY}'):
        raise HTTPException(status_code=401)
    assert graphiti is not None
    return graphiti


Client = Annotated[Graphiti, Depends(authorize)]


class Episode(BaseModel):
    group: str = Field(pattern=GROUP)
    # The caller's id for the episode; a second episode with the same id is skipped.
    id: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=30_000)
    source: Literal['message', 'text'] = 'message'
    description: str = Field(default='', max_length=200)
    # The Bot that wrote or saved it, returned with the facts drawn from it.
    author: str | None = Field(default=None, max_length=200)
    scope: dict[str, str] | None = Field(default=None)
    source_label: str | None = Field(default=None, max_length=200)
    at: AwareDatetime


class Query(BaseModel):
    group: str = Field(pattern=GROUP)
    query: str = Field(min_length=1, max_length=4_000)
    limit: int = Field(default=10, ge=1, le=50)


def episode_name(episode_id: str) -> str:
    return 'nuko:' + re.sub(r'[^\w.:-]', '-', episode_id)


@app.get('/healthcheck')
async def healthcheck():
    return {'status': 'healthy'}


@app.post('/v1/episodes')
async def add_episode(episode: Episode, client: Client):
    name = episode_name(episode.id)
    driver = client.driver.clone(database=episode.group)
    async with group_locks[episode.group]:
        records, _, _ = await driver.execute_query(
            'MATCH (e:Episodic {group_id: $group_id, name: $name}) RETURN e.uuid AS uuid LIMIT 1',
            group_id=episode.group,
            name=name,
            routing_='r',
        )
        if records:
            return {'added': False}
        if isinstance(driver, NukoFalkorDriver):
            await driver.ensure_indices(create_if_missing=True)
        reading.add(episode.group)
        try:
            async with extractions:
                added = await client.add_episode(
                    name=name,
                    episode_body=episode.body,
                    source_description=episode.description,
                    reference_time=episode.at.astimezone(UTC),
                    source=EpisodeType.message if episode.source == 'message' else EpisodeType.text,
                    group_id=episode.group,
                )
        finally:
            reading.discard(episode.group)
            # The episode may have saved a fact a Bot ended meanwhile from its earlier copy.
            for uuid, (at, reason) in list(pending_ends.pop(episode.group, {}).items()):
                await write_fact_end(driver, episode.group, uuid, at, reason)
        if episode.author is not None or episode.scope is not None or episode.source_label is not None:
            scope_json = (
                json.dumps(
                    {
                        k: v[:200]
                        for k, v in episode.scope.items()
                        if k in ('service', 'account', 'machine', 'purpose')
                        and isinstance(v, str)
                        and v.strip()
                    },
                    sort_keys=True,
                )
                if episode.scope
                else None
            )
            await driver.execute_query(
                'MATCH (e:Episodic {uuid: $uuid}) '
                'SET e.nuko_author = COALESCE($author, e.nuko_author), '
                'e.nuko_scope = COALESCE($scope_json, e.nuko_scope), '
                'e.nuko_source = COALESCE($source_label, e.nuko_source)',
                uuid=added.episode.uuid,
                author=episode.author,
                scope_json=scope_json,
                source_label=episode.source_label,
            )
    return {'added': True}


class EpisodeRef(BaseModel):
    group: str = Field(pattern=GROUP)
    id: str = Field(min_length=1, max_length=200)


@app.post('/v1/episodes/delete')
async def delete_episode(ref: EpisodeRef, client: Client):
    """Removes an episode and what only it supported, for Undo. An episode it never held is gone too.

    graphiti-core keeps facts that other episodes also support, and does not reopen a fact this
    episode ended.
    """
    name = episode_name(ref.id)
    driver = client.driver.clone(database=ref.group)
    async with group_locks[ref.group]:
        records, _, _ = await driver.execute_query(
            'MATCH (e:Episodic {group_id: $group_id, name: $name}) RETURN e.uuid AS uuid',
            group_id=ref.group,
            name=name,
            routing_='r',
        )
        if records and isinstance(driver, NukoFalkorDriver):
            await driver.ensure_indices(create_if_missing=False)
        for record in records or []:
            await client.remove_episode(record['uuid'], group_id=ref.group)
    return {'deleted': True}


class FactRef(BaseModel):
    group: str = Field(pattern=GROUP)
    uuid: str = Field(min_length=1, max_length=100)
    reason: str = Field(default='', max_length=500)


async def write_fact_end(driver, group: str, uuid: str, at: datetime, reason: str) -> bool:
    """Ends the fact at `at` unless it already ended by then. False when the group lacks it."""
    try:
        edge = await EntityEdge.get_by_uuid(driver, uuid, group_id=group)
    except EdgeNotFoundError:
        return False
    # A fact due to end later is still true; it ends now instead.
    if edge.invalid_at is None or edge.invalid_at > at:
        # Only the end fields, so a write by an episode being read at the same time stays.
        await driver.execute_query(
            'MATCH (:Entity)-[e:RELATES_TO {uuid: $uuid}]->(:Entity) WHERE e.group_id = $group_id '
            'SET e.invalid_at = $at, e.expired_at = COALESCE(e.expired_at, $at), '
            'e.nuko_end_reason = $reason',
            uuid=uuid,
            group_id=group,
            at=at,
            reason=reason,
        )
    return True


@app.post('/v1/facts/end')
async def end_fact(ref: FactRef, client: Client):
    """Marks a fact as no longer true from now, the way Graphiti ends a contradicted one.

    The fact stays in the graph with its end date, so search still finds it, dated. It does not
    wait for the group's lock: an episode holds it for minutes while Graphiti reads it, and writes
    the end again when it is saved.
    """
    driver = client.driver.clone(database=ref.group)
    now = datetime.now(UTC)
    # Recorded before the write, so an episode read meanwhile writes it again after it saves.
    end = (now, ref.reason)
    pending = pending_ends[ref.group]
    pending[ref.uuid] = end
    ended = await write_fact_end(driver, ref.group, ref.uuid, now, ref.reason)
    # No episode was being read since, so none holds an earlier copy of the fact.
    if (
        ref.group not in reading
        and pending_ends.get(ref.group) is pending
        and pending.get(ref.uuid) == end
    ):
        del pending[ref.uuid]
    return {'ended': ended}


def iso(value: datetime | None) -> str | None:
    return None if value is None else value.astimezone(UTC).isoformat()


async def _load_episode_metadata(
    driver: Any, episodes: list[str]
) -> tuple[dict[str, str], dict[str, str], dict[str, dict[str, str]], dict[str, str]]:
    authors: dict[str, str] = {}
    episode_ids: dict[str, str] = {}
    episode_scopes: dict[str, dict[str, str]] = {}
    episode_sources: dict[str, str] = {}
    if not episodes:
        return authors, episode_ids, episode_scopes, episode_sources
    records, _, _ = await driver.execute_query(
        'MATCH (e:Episodic) WHERE e.uuid IN $uuids '
        'RETURN e.uuid AS uuid, e.nuko_author AS author, e.name AS name, '
        'e.nuko_scope AS scope_json, e.nuko_source AS source_label',
        uuids=episodes,
        routing_='r',
    )
    for record in records or []:
        if record.get('author') is not None:
            authors[record['uuid']] = record['author']
        name = record.get('name')
        if isinstance(name, str) and name:
            episode_ids[record['uuid']] = name[5:] if name.startswith('nuko:') else name
        raw_scope = record.get('scope_json')
        if isinstance(raw_scope, str) and raw_scope:
            try:
                parsed_scope = json.loads(raw_scope)
                if isinstance(parsed_scope, dict) and parsed_scope:
                    episode_scopes[record['uuid']] = parsed_scope
            except json.JSONDecodeError:
                pass
        source_label = record.get('source_label')
        if isinstance(source_label, str) and source_label:
            episode_sources[record['uuid']] = source_label
    return authors, episode_ids, episode_scopes, episode_sources


def _iso_any(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return iso(value)
    if isinstance(value, str) and value.strip():
        return value
    return None


def _format_fact_record(
    uuid: str,
    fact: str,
    valid_at: Any,
    invalid_at: Any,
    created_at: Any,
    expired_at: Any,
    edge_episodes: list[str] | None,
    authors: dict[str, str],
    episode_ids: dict[str, str],
    episode_scopes: dict[str, dict[str, str]],
    episode_sources: dict[str, str],
) -> dict[str, Any]:
    ep_list = [e for e in (edge_episodes or []) if isinstance(e, str)]
    return {
        'uuid': uuid,
        'fact': fact,
        'valid_at': _iso_any(valid_at),
        'invalid_at': _iso_any(invalid_at),
        'created_at': _iso_any(created_at) or datetime.now(UTC).isoformat(),
        'expired_at': _iso_any(expired_at),
        'authors': sorted({authors[u] for u in ep_list if u in authors}),
        'episodes': sorted({episode_ids[u] for u in ep_list if u in episode_ids}),
        'scopes': [episode_scopes[u] for u in ep_list if u in episode_scopes],
        'sources': sorted({episode_sources[u] for u in ep_list if u in episode_sources}),
    }


class FactListRequest(BaseModel):
    group: str = Field(pattern=GROUP)
    limit: int = Field(default=500, ge=1, le=1000)
    include_ended: bool = False


class FactReadRequest(BaseModel):
    group: str = Field(pattern=GROUP)
    uuids: list[str] = Field(min_length=1, max_length=200)


class FactRestoreRequest(BaseModel):
    group: str = Field(pattern=GROUP)
    uuid: str = Field(min_length=1, max_length=100)
    reason: str = Field(default='', max_length=500)


@app.post('/v1/facts/list')
async def list_facts(req: FactListRequest, client: Client):
    """Lists stored facts for one group newest-first (bounded, read-only) for nightly cleanup."""
    driver = client.driver.clone(database=req.group)
    if isinstance(driver, NukoFalkorDriver):
        await driver.ensure_indices(create_if_missing=False)
    where_active = '' if req.include_ended else ' AND e.invalid_at IS NULL AND e.expired_at IS NULL'
    records, _, _ = await driver.execute_query(
        f'MATCH (:Entity)-[e:RELATES_TO]->(:Entity) '
        f'WHERE e.group_id = $group_id{where_active} '
        'RETURN e.uuid AS uuid, e.fact AS fact, e.valid_at AS valid_at, '
        'e.invalid_at AS invalid_at, e.created_at AS created_at, '
        'e.expired_at AS expired_at, e.episodes AS episodes '
        'ORDER BY e.created_at DESC LIMIT $limit',
        group_id=req.group,
        limit=req.limit + 1,
        routing_='r',
    )
    rows = records or []
    truncated = len(rows) > req.limit
    kept = rows[: req.limit]
    episodes = sorted(
        {
            u
            for row in kept
            for u in (row.get('episodes') or [])
            if isinstance(u, str)
        }
    )
    authors, episode_ids, episode_scopes, episode_sources = await _load_episode_metadata(
        driver, episodes
    )
    return {
        'facts': [
            _format_fact_record(
                row['uuid'],
                row.get('fact') or '',
                row.get('valid_at'),
                row.get('invalid_at'),
                row.get('created_at'),
                row.get('expired_at'),
                row.get('episodes'),
                authors,
                episode_ids,
                episode_scopes,
                episode_sources,
            )
            for row in kept
            if isinstance(row.get('uuid'), str)
        ],
        'truncated': truncated,
    }


@app.post('/v1/facts/read')
async def read_facts(req: FactReadRequest, client: Client):
    """Reads specific facts by uuid (valid or invalidated) for cleanup verification and Undo."""
    driver = client.driver.clone(database=req.group)
    if isinstance(driver, NukoFalkorDriver):
        await driver.ensure_indices(create_if_missing=False)
    records, _, _ = await driver.execute_query(
        'MATCH (:Entity)-[e:RELATES_TO]->(:Entity) '
        'WHERE e.group_id = $group_id AND e.uuid IN $uuids '
        'RETURN e.uuid AS uuid, e.fact AS fact, e.valid_at AS valid_at, '
        'e.invalid_at AS invalid_at, e.created_at AS created_at, '
        'e.expired_at AS expired_at, e.episodes AS episodes',
        group_id=req.group,
        uuids=req.uuids,
        routing_='r',
    )
    rows = records or []
    episodes = sorted(
        {
            u
            for row in rows
            for u in (row.get('episodes') or [])
            if isinstance(u, str)
        }
    )
    authors, episode_ids, episode_scopes, episode_sources = await _load_episode_metadata(
        driver, episodes
    )
    return {
        'facts': [
            _format_fact_record(
                row['uuid'],
                row.get('fact') or '',
                row.get('valid_at'),
                row.get('invalid_at'),
                row.get('created_at'),
                row.get('expired_at'),
                row.get('episodes'),
                authors,
                episode_ids,
                episode_scopes,
                episode_sources,
            )
            for row in rows
            if isinstance(row.get('uuid'), str)
        ]
    }


@app.post('/v1/facts/restore')
async def restore_fact(req: FactRestoreRequest, client: Client):
    """Restores a previously ended fact to active state for lossless nightly-cleanup Undo."""
    driver = client.driver.clone(database=req.group)
    pending_ends.get(req.group, {}).pop(req.uuid, None)
    records, _, _ = await driver.execute_query(
        'MATCH (:Entity)-[e:RELATES_TO {uuid: $uuid}]->(:Entity) WHERE e.group_id = $group_id '
        'SET e.invalid_at = NULL, e.expired_at = NULL, e.nuko_end_reason = NULL '
        'RETURN e.uuid AS uuid',
        uuid=req.uuid,
        group_id=req.group,
    )
    return {'restored': bool(records)}


@app.post('/v1/search')
async def search(query: Query, client: Client):
    if not query.query.strip():
        return {'facts': []}
    driver = client.driver.clone(database=query.group)
    if isinstance(driver, NukoFalkorDriver):
        await driver.ensure_indices(create_if_missing=False)
    query_vector = await embed_query(client, query.query)
    config = EDGE_HYBRID_SEARCH_RRF.model_copy(update={'limit': query.limit})
    results = await client.search_(
        query.query,
        config=config,
        group_ids=[query.group],
        query_vector=query_vector,
    )
    episodes = sorted({uuid for edge in results.edges for uuid in edge.episodes or []})
    authors, episode_ids, episode_scopes, episode_sources = await _load_episode_metadata(
        driver, episodes
    )
    return {
        'facts': [
            _format_fact_record(
                edge.uuid,
                edge.fact,
                edge.valid_at,
                edge.invalid_at,
                edge.created_at,
                edge.expired_at,
                edge.episodes,
                authors,
                episode_ids,
                episode_scopes,
                episode_sources,
            )
            for edge in results.edges
        ]
    }
