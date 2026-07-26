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
import { readFile, writeFile } from 'fs/promises';
import { createHash } from 'crypto';
import { MINUTES_PER_EXCHANGE, advance_world_time } from './util/game_time';
import { agentDir, assertSlugs } from './util/slug_utils';
import { withFileLock } from './util/fs_util';
import { append_memories } from './util/memory_util';
import { WorldLocation } from '../interfaces/WorldLocation';
import { enqueue_job, register_applier, supersede_jobs, Job } from './job_queue';
import { bump_accumulator } from './reflection';

export interface PerceptionNpc {
    npcId: string;
    name: string;
    location: string | null;   // resolved to the world location's display name when possible
    activity: string | null;
    coreTraits: string;        // the voice the distilled observation is written in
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
const MAX_OBSERVATIONS = 3;    // distilled takeaways per NPC per exchange

const TRUNCATE = 280;
const truncate = (s: string) => s.length > TRUNCATE ? s.slice(0, TRUNCATE) + '…' : s;

// Dedupe (handoff): an exact re-observe of an already-seen exchange is dropped, and the world
// clock ticks once per distinct player message — a swipe re-judges the exchange, it doesn't pass
// more time.
// ponytail: in-memory rings — a plugin restart forgets them, but duplicates only arrive within a
// session (observe fires on GENERATION_ENDED); persist them in world.json if that proves false.
const SEEN_CAP = 50;
const seenExchanges = new Map<string, string[]>();
const seenPlayerMsgs = new Map<string, string[]>();
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
function remember(ring: Map<string, string[]>, worldId: string, hash: string): boolean {
    const seen = ring.get(worldId) ?? [];
    if (seen.indexOf(hash) !== -1) return true;
    seen.push(hash);
    if (seen.length > SEEN_CAP) seen.shift();
    ring.set(worldId, seen);
    return false;
}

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
    if (remember(seenExchanges, worldId, sha1(userMessage + '\n' + botMessage))) return null; // exact duplicate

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
                coreTraits: card.immutable?.core_traits ?? '',
            };
        } catch {
            return null; // stale trigger for a deleted/unknown NPC
        }
    }))).filter((n): n is PerceptionNpc => n !== null);

    if (npcs.length === 0) return null;

    // A swipe/regenerate re-observes the same user message with a fresh bot reply: retire the stale
    // pending judgment AND purge memories an earlier swipe already wrote — only the reply the
    // player kept is canon. Keyed on the exchange hash stamped into perception records, so it
    // also works across plugin restarts.
    await supersede_jobs(rootDirectory, worldId, 'perception', j => (j.payload as PerceptionPayload).userMessage === userMessage);
    await purge_exchange_memories(rootDirectory, worldId, npcs.map(n => n.npcId), sha1(userMessage));

    // Exchanges move game time (§6.2a) — once per distinct player message, after stamping timeGt
    if (!remember(seenPlayerMsgs, worldId, sha1(userMessage)))
        await advance_world_time(rootDirectory, worldId, MINUTES_PER_EXCHANGE).catch(() => { /* unscaffolded world: clock stays put */ });

    const payload: PerceptionPayload = { npcs, userMessage, botMessage, timeGt };
    return enqueue_job(rootDirectory, worldId, 'perception', payload, PERCEPTION_PRIORITY);
}

// Drop the records a superseded swipe wrote (matched by exchange hash) from each NPC's stream,
// and retire pending scoring jobs that reference them. Unparseable lines are kept verbatim.
// ponytail: the accumulator already counted the purged importances and isn't rolled back — same
// coarse-threshold stance as fine scoring (see reflection.ts).
async function purge_exchange_memories(rootDirectory: string, worldId: string, npcIds: string[], exchangeHash: string): Promise<void> {
    for (const npcId of npcIds) {
        const memPath = join(agentDir(rootDirectory, worldId, npcId), 'memories.jsonl');
        const purged: string[] = [];
        await withFileLock(memPath, async () => {
            let lines: string[];
            try { lines = (await readFile(memPath, 'utf-8')).split('\n'); } catch { return; } // no stream yet
            const kept = lines.filter(line => {
                if (!line.trim()) return true;
                try {
                    const rec = JSON.parse(line);
                    if (rec.exchange === exchangeHash) { purged.push(rec.id); return false; }
                } catch { /* hand-edited line, keep verbatim */ }
                return true;
            });
            if (purged.length) await writeFile(memPath, kept.join('\n'));
        });
        if (purged.length) {
            await supersede_jobs(rootDirectory, worldId, 'scoring', j =>
                ((j.payload as ScoringPayload).memories ?? []).some(m => purged.indexOf(m.id) !== -1));
            console.log(`[NPC ENGINE BACKEND] ${purged.length} superseded swipe memor(y/ies) purged for NPC ${npcId} (${worldId})`);
        }
    }
}

// Applier: validate the whole result before writing anything (all-or-nothing, so a retry after a
// malformed entry can't duplicate memories), then append each perceiving NPC's observations and
// enqueue fine scoring for the ones whose tier earns it.
//
// The same LLM call that judges perception also distills what the NPC took away from the exchange,
// in their own first person ("Talk of the caravan again — the third rumour this week"), so memories
// are recollections rather than transcript copies. An executor that returns no observations (older
// extension build) falls back to the verbatim templates.
async function apply_perception(rootDirectory: string, worldId: string, job: Job): Promise<void> {
    const { npcs, userMessage, botMessage, timeGt } = job.payload as PerceptionPayload;
    const results = (job.result as any)?.results;
    if (!Array.isArray(results)) throw new Error('perception result missing results[]');

    const judged = new Map<string, string[] | null>(); // null = didn't perceive; [] = perceived, no distillation
    for (const r of results) {
        if (typeof r?.npcId !== 'string' || typeof r?.perceived !== 'boolean') throw new Error('malformed perception result entry');
        if (r.observations !== undefined && !Array.isArray(r.observations)) throw new Error('perception observations must be an array');
        const texts = (r.observations ?? [])
            .filter((o: unknown) => typeof o === 'string' && o.trim())
            .slice(0, MAX_OBSERVATIONS)         // a chatty model doesn't get to flood the stream
            .map((o: string) => truncate(o.trim()));
        judged.set(r.npcId, r.perceived ? texts : null);
    }
    const missing = npcs.filter(n => !judged.has(n.npcId));
    if (missing.length) throw new Error(`perception result missing NPCs: ${missing.map(n => n.npcId).join(', ')}`);

    for (const npc of npcs) {
        const distilled = judged.get(npc.npcId);
        if (!distilled) continue;
        assertSlugs(npc.npcId); // payload could come from a hand-edited queue.jsonl

        const texts = distilled.length ? distilled : [
            `The player said/did: "${truncate(userMessage)}"`,
            ...(botMessage.trim() ? [`What happened around me: "${truncate(botMessage)}"`] : []),
        ];
        const records = await append_memories(rootDirectory, worldId, npc.npcId, texts.map(text => ({
            type: 'observation',
            text,
            importance: 5,                 // provisional; fine scoring refines it below
            exchange: sha1(userMessage),   // swipe supersession key: a re-observe purges these records
        })), timeGt);
        console.log(`[NPC ENGINE BACKEND] ${records.length} observation(s) written for NPC ${npc.npcId} (${worldId})`);

        const dir = agentDir(rootDirectory, worldId, npc.npcId);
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
