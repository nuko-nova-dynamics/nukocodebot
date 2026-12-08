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
from collections import defaultdict
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated, Literal

from falkordb.asyncio import FalkorDB
from fastapi import Depends, FastAPI, Header, HTTPException
from graphiti_core import Graphiti
from graphiti_core.cross_encoder.openai_reranker_client import OpenAIRerankerClient
from graphiti_core.driver.falkordb_driver import FalkorDriver
from graphiti_core.edges import EntityEdge
from graphiti_core.embedder.openai import OpenAIEmbedder, OpenAIEmbedderConfig
from graphiti_core.errors import EdgeNotFoundError
from graphiti_core.llm_client.config import LLMConfig
from graphiti_core.llm_client.openai_client import OpenAIClient
from graphiti_core.nodes import EpisodeType
from graphiti_core.search.search_config_recipes import EDGE_HYBRID_SEARCH_RRF
from pydantic import AwareDatetime, BaseModel, Field

GROUP = r'^[A-Za-z0-9_-]{1,100}$'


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
        graph_driver=FalkorDriver(falkor_db=falkor),
        llm_client=OpenAIClient(llm),
        embedder=embedder,
        # Search uses reciprocal rank fusion, so the reranker is never called.
        cross_encoder=OpenAIRerankerClient(llm),
    )


API_KEY = env('GRAPHITI_API_KEY')
graphiti: Graphiti | None = None
# Graphiti adds one group's episodes one at a time; each group is its own FalkorDB graph.
group_locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
# Each extraction makes several model calls; the rest wait their turn instead of piling up.
extractions = asyncio.Semaphore(int(os.environ.get('GRAPHITI_MAX_EXTRACTIONS') or 2))


@asynccontextmanager
async def lifespan(_: FastAPI):
    global graphiti
    graphiti = build_graphiti()
    await graphiti.build_indices_and_constraints()
    yield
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
    async with group_locks[episode.group]:
        records, _, _ = await client.driver.clone(database=episode.group).execute_query(
            'MATCH (e:Episodic {group_id: $group_id, name: $name}) RETURN e.uuid AS uuid LIMIT 1',
            group_id=episode.group,
            name=name,
        )
        if records:
            return {'added': False}
        async with extractions:
            added = await client.add_episode(
                name=name,
                episode_body=episode.body,
                source_description=episode.description,
                reference_time=episode.at.astimezone(UTC),
                source=EpisodeType.message if episode.source == 'message' else EpisodeType.text,
                group_id=episode.group,
            )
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
            await client.driver.clone(database=episode.group).execute_query(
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
    async with group_locks[ref.group]:
        records, _, _ = await client.driver.clone(database=ref.group).execute_query(
            'MATCH (e:Episodic {group_id: $group_id, name: $name}) RETURN e.uuid AS uuid',
            group_id=ref.group,
            name=name,
        )
        for record in records or []:
            await client.remove_episode(record['uuid'], group_id=ref.group)
    return {'deleted': True}


class FactRef(BaseModel):
    group: str = Field(pattern=GROUP)
    uuid: str = Field(min_length=1, max_length=100)
    reason: str = Field(default='', max_length=500)


@app.post('/v1/facts/end')
async def end_fact(ref: FactRef, client: Client):
    """Marks a fact as no longer true from now, the way Graphiti ends a contradicted one.

    The fact stays in the graph with its end date, so search still finds it, dated.
    """
    driver = client.driver.clone(database=ref.group)
    async with group_locks[ref.group]:
        try:
            edge = await EntityEdge.get_by_uuid(driver, ref.uuid, group_id=ref.group)
        except EdgeNotFoundError:
            return {'ended': False}
        now = datetime.now(UTC)
        # A fact due to end later is still true; it ends now instead.
        if edge.invalid_at is None or edge.invalid_at > now:
            # Saving writes every field, so the edge needs its embedding back first.
            await edge.load_fact_embedding(driver)
            edge.invalid_at = now
            edge.expired_at = edge.expired_at or now
            edge.attributes = {**(edge.attributes or {}), 'nuko_end_reason': ref.reason}
            await edge.save(driver)
    return {'ended': True}


def iso(value: datetime | None) -> str | None:
    return None if value is None else value.astimezone(UTC).isoformat()


@app.post('/v1/search')
async def search(query: Query, client: Client):
    config = EDGE_HYBRID_SEARCH_RRF.model_copy(update={'limit': query.limit})
    results = await client.search_(query.query, config=config, group_ids=[query.group])
    episodes = sorted({uuid for edge in results.edges for uuid in edge.episodes or []})
    authors: dict[str, str] = {}
    episode_ids: dict[str, str] = {}
    episode_scopes: dict[str, dict[str, str]] = {}
    episode_sources: dict[str, str] = {}
    if episodes:
        records, _, _ = await client.driver.clone(database=query.group).execute_query(
            'MATCH (e:Episodic) WHERE e.uuid IN $uuids '
            'RETURN e.uuid AS uuid, e.nuko_author AS author, e.name AS name, '
            'e.nuko_scope AS scope_json, e.nuko_source AS source_label',
            uuids=episodes,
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
    return {
        'facts': [
            {
                'uuid': edge.uuid,
                'fact': edge.fact,
                'valid_at': iso(edge.valid_at),
                'invalid_at': iso(edge.invalid_at),
                'created_at': iso(edge.created_at),
                'expired_at': iso(edge.expired_at),
                'authors': sorted(
                    {authors[uuid] for uuid in edge.episodes or [] if uuid in authors}
                ),
                'episodes': sorted(
                    {episode_ids[uuid] for uuid in edge.episodes or [] if uuid in episode_ids}
                ),
                'scopes': [
                    episode_scopes[uuid]
                    for uuid in edge.episodes or []
                    if uuid in episode_scopes
                ],
                'sources': sorted(
                    {episode_sources[uuid] for uuid in edge.episodes or [] if uuid in episode_sources}
                ),
            }
            for edge in results.edges
        ]
    }
