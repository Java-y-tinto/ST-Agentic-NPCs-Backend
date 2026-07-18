// The memory pipeline: producers + appliers for the 'perception' and 'scoring' job types.
//
// perception — after each exchange, the client executor asks the LLM which triggered NPCs actually
// perceived it ("Varik is at The Forge, smithing — did he perceive this?"); only those form
// memories. Fixes both naive-gate failure modes: "kept chatting without re-naming the place"
// (missed) and "gossiping about him from far away" (false hit).
//
// scoring — fine importance refinement (§4.2): freshly written observations of secondary/major
// NPCs with provisional importance ≥5 get re-scored 1–10 by the LLM in batches of ≤10.
import { join } from 'path';
import { readFile, appendFile, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { agentDir, assertSlugs } from './util/slug_utils';
import { withFileLock } from './util/fs_util';
import { WorldLocation } from '../interfaces/WorldLocation';
import { enqueue_job, register_applier, supersede_jobs, Job } from './job_queue';
import { bump_accumulator } from './reflection';

export interface PerceptionNpc {
    npcId: string;
    name: string;
    location: string | null;   // resolved to the world location's display name when possible
    activity: string | null;
}

export interface PerceptionPayload {
    npcs: PerceptionNpc[];
    userMessage: string;
    botMessage: string;
    timeGt: string;            // game time of the exchange, not of job execution
}

export interface ScoringPayload {
    npcId: string;
    npcName: string;           // one NPC per job keeps the prompt honest ("how crucial for <name>")
    memories: { id: string; text: string }[];
}

// Expected executor results:
//   perception: { results: [{ npcId, perceived: boolean }] }   — every payload NPC judged
//   scoring:    { scores:  [{ id, importance: 1-10 }] }        — every payload memory scored
const PERCEPTION_PRIORITY = 5; // upstream of scoring/reflection: memories must exist to be scored
const SCORING_PRIORITY = 5;    // same band as perception (catch-up > perception/scoring > reflection)
const SCORING_BATCH = 10;      // ≤10 memories per LLM call (§4.2)
const SCORING_MIN = 5;         // only provisional ≥5 is worth a refinement call
const FINE_TIERS = new Set(['secondary', 'major']); // minor NPCs never trigger background LLM work

const TRUNCATE = 280;
const truncate = (s: string) => s.length > TRUNCATE ? s.slice(0, TRUNCATE) + '…' : s;

// Enqueue one perception job covering all triggered NPCs (one LLM call judges the whole batch).
// Returns null when none of the npcIds resolve to a real agent (stale triggers).
export async function observe_exchange(
    rootDirectory: string,
    worldId: string,
    npcIds: string[],
    userMessage: string,
    botMessage: string,
): Promise<Job | null> {
    assertSlugs(worldId, ...npcIds);

    let timeGt = 'd1 08:00';
    let locations: WorldLocation[] = [];
    try {
        const world = JSON.parse(await readFile(join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json'), 'utf-8'));
        timeGt = world.time_gt ?? timeGt;
        locations = Array.isArray(world.locations) ? world.locations : [];
    } catch { /* world.json unreadable -> locations stay unresolved, judgment still possible */ }

    const npcs = (await Promise.all(npcIds.map(async (id): Promise<PerceptionNpc | null> => {
        try {
            const dir = agentDir(rootDirectory, worldId, id);
            const card = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8'));
            const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf-8'));
            const here = locations.find(l => l.id === state.location || l.name === state.location);
            return {
                npcId: id,
                name: card.immutable?.name ?? id,
                location: here?.name ?? state.location ?? null,
                activity: state.activity ?? null,
            };
        } catch {
            return null; // stale trigger for a deleted/unknown NPC
        }
    }))).filter((n): n is PerceptionNpc => n !== null);

    if (npcs.length === 0) return null;

    // A swipe/regenerate re-observes the same user message with a fresh bot reply: retire the stale
    // pending judgment so only the latest one runs.
    // ponytail: a judgment already in flight or applied can't be recalled — memories formed from a
    // rejected swipe are a known ceiling until memory tombstones exist (F5).
    await supersede_jobs(rootDirectory, worldId, 'perception', j => (j.payload as PerceptionPayload).userMessage === userMessage);

    const payload: PerceptionPayload = { npcs, userMessage, botMessage, timeGt };
    return enqueue_job(rootDirectory, worldId, 'perception', payload, PERCEPTION_PRIORITY);
}

// Applier: validate the whole result before writing anything (all-or-nothing, so a retry after a
// malformed entry can't duplicate memories), then append template observations for perceiving NPCs
// and enqueue fine scoring for the ones whose tier earns it.
// ponytail: template observations (§4.1 cheap mode); upgrade = have the same LLM call return
// distilled first-person observations per NPC and write those instead.
async function apply_perception(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcs, userMessage, botMessage, timeGt } = job.payload as PerceptionPayload;
    const results = (job.result as any)?.results;
    if (!Array.isArray(results)) throw new Error('perception result missing results[]');

    const judged = new Map<string, boolean>();
    for (const r of results) {
        if (typeof r?.npcId !== 'string' || typeof r?.perceived !== 'boolean') throw new Error('malformed perception result entry');
        judged.set(r.npcId, r.perceived);
    }
    const missing = npcs.filter(n => !judged.has(n.npcId));
    if (missing.length) throw new Error(`perception result missing NPCs: ${missing.map(n => n.npcId).join(', ')}`);

    const wt = Math.floor(Date.now() / 1000);
    for (const npc of npcs) {
        if (!judged.get(npc.npcId)) continue;
        assertSlugs(npc.npcId); // payload could come from a hand-edited queue.jsonl

        const records = [
            { text: `The player said/did: "${truncate(userMessage)}"`, importance: 5 },
            botMessage.trim() ? { text: `What happened around me: "${truncate(botMessage)}"`, importance: 5 } : null,
        ].filter((o): o is { text: string; importance: number } => o !== null).map(o => ({
            id: `m-${randomUUID()}`,
            type: 'observation',
            gt: timeGt,
            wt,
            text: o.text,
            importance: o.importance,
            last_access: wt,
        }));

        const dir = agentDir(rootDirectory, worldId, npc.npcId);
        const memPath = join(dir, 'memories.jsonl');
        // Leading \n guards against a hand-edited file missing its trailing newline; blanks are filtered on read
        const lines = '\n' + records.map(rec => JSON.stringify(rec) + '\n').join('');
        await withFileLock(memPath, () => appendFile(memPath, lines));
        console.log(`[NPC ENGINE BACKEND] ${records.length} observation(s) written for NPC ${npc.npcId} (${worldId})`);

        let tier = '';
        try { tier = JSON.parse(await readFile(join(dir, 'card.json'), 'utf-8')).importance_tier; } catch { /* no card: no refinement, no reflection */ }

        // Feed the reflection accumulator (§5); crossing the tier threshold enqueues the reflection chain
        await bump_accumulator(rootDirectory, worldId, npc.npcId, npc.name, tier, records.reduce((sum, rec) => sum + rec.importance, 0));

        // Fine importance scoring (§4.2) for secondary/major NPCs
        if (!FINE_TIERS.has(tier)) continue;
        const scorable = records.filter(rec => rec.importance >= SCORING_MIN).map(rec => ({ id: rec.id, text: rec.text }));
        for (let i = 0; i < scorable.length; i += SCORING_BATCH) {
            const payload: ScoringPayload = { npcId: npc.npcId, npcName: npc.name, memories: scorable.slice(i, i + SCORING_BATCH) };
            await enqueue_job(rootDirectory, worldId, 'scoring', payload, SCORING_PRIORITY);
        }
    }
}

// Applier for 'scoring': validate everything, then rewrite the scored memories' importance in
// place. Unparseable (hand-edited) lines are preserved verbatim.
async function apply_scoring(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcId, memories } = job.payload as ScoringPayload;
    assertSlugs(npcId);
    const scores = (job.result as any)?.scores;
    if (!Array.isArray(scores)) throw new Error('scoring result missing scores[]');

    const wanted = new Set(memories.map(m => m.id));
    const byId = new Map<string, number>();
    for (const s of scores) {
        if (typeof s?.id !== 'string' || !wanted.has(s.id)) throw new Error('scoring result contains unknown memory id');
        if (!Number.isInteger(s.importance) || s.importance < 1 || s.importance > 10) throw new Error('importance must be an integer 1-10');
        byId.set(s.id, s.importance);
    }
    const missing = [...wanted].filter(id => !byId.has(id));
    if (missing.length) throw new Error(`scoring result missing memory ids: ${missing.join(', ')}`);

    const memPath = join(agentDir(rootDirectory, worldId, npcId), 'memories.jsonl');
    await withFileLock(memPath, async () => {
        const lines = (await readFile(memPath, 'utf-8')).split('\n');
        const updated = lines.map(line => {
            if (!line.trim()) return line;
            try {
                const rec = JSON.parse(line);
                if (byId.has(rec.id)) { rec.importance = byId.get(rec.id); return JSON.stringify(rec); }
            } catch { /* hand-edited line, keep verbatim */ }
            return line;
        });
        await writeFile(memPath, updated.join('\n'));
    });
    console.log(`[NPC ENGINE BACKEND] ${byId.size} importance score(s) refined for NPC ${npcId} (${worldId})`);
}

register_applier('perception', apply_perception);
register_applier('scoring', apply_scoring);
