// Top-k memory retrieval per triggered NPC.
// score = recency + importance + relevance (α=β=γ=1, design doc §3.1)
import { join } from 'path';
import { readFile } from 'fs/promises';
import { agentDir, assertSlugs } from '../util/slug_utils';

export interface RetrievedMemory {
    id: string;
    text: string;
    type: string;
    gt: string;
    score: number;
}

export interface NpcContext {
    npcId: string;
    name: string;
    location: string | null;
    activity: string | null;
    appearance: string | null;
    memories: RetrievedMemory[];
}

// "d3 14:05" -> game hours elapsed since d1 00:00
export function gameHours(gt: string): number {
    const m = /^d(\d+)\s+(\d{1,2}):(\d{2})$/.exec(gt ?? '');
    if (!m) return 0;
    return (Number(m[1]) - 1) * 24 + Number(m[2]) + Number(m[3]) / 60;
}

const tokenize = (s: string): Set<string> => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);

// ponytail: relevance is query-token overlap; swap for cosine over embeddings (transformers.js, §3.3) when it falls short
export function scoreMemory(mem: any, queryTokens: Set<string>, nowHours: number): number {
    const recency = Math.pow(0.995, Math.max(0, nowHours - gameHours(mem.gt)));
    const importance = (Number(mem.importance) || 5) / 10;
    const memTokens = tokenize(String(mem.text ?? ''));
    let overlap = 0;
    for (const t of queryTokens) if (memTokens.has(t)) overlap++;
    const relevance = queryTokens.size ? overlap / queryTokens.size : 0;
    return recency + importance + relevance;
}

async function worldHours(rootDirectory: string, worldId: string): Promise<number> {
    try {
        const world = JSON.parse(await readFile(join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json'), 'utf-8'));
        return gameHours(world.time_gt);
    } catch {
        return 0; // world clock unreadable -> every memory counts as fresh
    }
}

async function readStream(rootDirectory: string, worldId: string, npcId: string): Promise<any[]> {
    try {
        return (await readFile(join(agentDir(rootDirectory, worldId, npcId), 'memories.jsonl'), 'utf-8'))
            .split('\n')
            .filter(line => line.trim())
            .flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    } catch {
        return []; // no memories yet
    }
}

// The scored top-k of one NPC's stream against a query.
export async function top_k_memories(rootDirectory: string, worldId: string, npcId: string, query: string, k = 12): Promise<RetrievedMemory[]> {
    assertSlugs(worldId, npcId);
    const nowHours = await worldHours(rootDirectory, worldId);
    const queryTokens = tokenize(query);
    return (await readStream(rootDirectory, worldId, npcId))
        .map(m => ({
            id: String(m.id ?? ''),
            text: String(m.text ?? ''),
            type: m.type ?? 'observation',
            gt: m.gt ?? '',
            score: scoreMemory(m, queryTokens, nowHours),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, k);
}

// The last n records of one NPC's stream, oldest first (reflection's raw material).
export async function recent_memories(rootDirectory: string, worldId: string, npcId: string, n: number): Promise<{ id: string; text: string }[]> {
    assertSlugs(worldId, npcId);
    return (await readStream(rootDirectory, worldId, npcId))
        .slice(-n)
        .map(m => ({ id: String(m.id ?? ''), text: String(m.text ?? '') }));
}

/**
 * For each triggered NPC, return its identity/state plus the top-k memories scored against the query.
 * NPCs without a readable card.json are silently skipped (stale trigger, deleted agent).
 */
export async function aggregate_npc_context(
    rootDirectory: string,
    worldId: string,
    npcIds: string[],
    query: string,
    k = 12,
): Promise<NpcContext[]> {
    assertSlugs(worldId, ...npcIds);

    const results = await Promise.all(npcIds.map(async (id): Promise<NpcContext | null> => {
        const dir = agentDir(rootDirectory, worldId, id);
        let card: any;
        try {
            card = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8'));
        } catch {
            return null;
        }

        let state: any = {};
        try {
            state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf-8'));
        } catch { /* unreadable state doesn't block retrieval */ }

        return {
            npcId: id,
            name: card.immutable?.name ?? id,
            location: state.location ?? null,
            activity: state.activity ?? null,
            appearance: state.appearance_notes || null,
            memories: await top_k_memories(rootDirectory, worldId, id, query, k),
        };
    }));

    return results.filter((r): r is NpcContext => r !== null);
}
