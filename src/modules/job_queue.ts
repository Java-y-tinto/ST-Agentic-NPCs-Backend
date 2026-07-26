// Job queue (§6.3): the plugin owns and persists jobs; the client executor leases and resolves them
// with generateRaw. Persistence is an append-only queue.jsonl per world (every state change appends
// the full job), folded on boot: last line per id wins, terminal jobs dropped, stale leases revived.
import { join } from 'path';
import { appendFile, readFile, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { assertSlugs } from './util/slug_utils';

export type JobStatus = 'pending' | 'leased' | 'done' | 'failed';

export interface Job {
    id: string;
    type: string;          // e.g. 'perception', 'scoring', 'reflection' — appliers land with each type
    payload: unknown;
    priority: number;      // higher first; ties FIFO by createdAt (catch-up > scoring > reflection)
    status: JobStatus;
    attempts: number;      // counts leases; capped at MAX_ATTEMPTS
    leaseUntil: number;    // epoch ms, 0 while not leased
    createdAt: number;
    result?: unknown;
    error?: string;
}

const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 3;

// Result appliers: the side effects a finished job performs on world state (write memories, update
// scores…). Registered by the module that owns the job type. A throwing applier (e.g. on the '{}'
// schema-fallback result, §6.5) re-queues the job exactly like an executor failure.
export type JobApplier = (root: string, worldId: string, job: Job) => Promise<void>;
const appliers = new Map<string, JobApplier>();
export const register_applier = (type: string, fn: JobApplier): void => { appliers.set(type, fn); };

// ponytail: module-level cache works because ST loads server plugins once per process
const queues = new Map<string, Map<string, Job>>();

const queuePath = (root: string, worldId: string) => join(root, 'npc-engine', 'worlds', worldId, 'queue.jsonl');
const persist = (path: string, job: Job) => appendFile(path, JSON.stringify(job) + '\n');

async function load(root: string, worldId: string): Promise<{ path: string; q: Map<string, Job> }> {
    assertSlugs(worldId);
    const path = queuePath(root, worldId);
    let q = queues.get(path);
    if (q) return { path, q };

    q = new Map();
    try {
        for (const line of (await readFile(path, 'utf-8')).split('\n')) {
            if (!line.trim()) continue;
            try { const j = JSON.parse(line) as Job; q.set(j.id, j); } catch { /* torn write, skip */ }
        }
    } catch { /* no queue file yet */ }

    for (const [id, j] of q) {
        if (j.status === 'done' || j.status === 'failed') q.delete(id);
        else if (j.status === 'leased') { j.status = 'pending'; j.leaseUntil = 0; } // plugin restarted mid-lease
    }
    await writeFile(path, [...q.values()].map(j => JSON.stringify(j) + '\n').join(''));
    queues.set(path, q);
    return { path, q };
}

export async function enqueue_job(root: string, worldId: string, type: string, payload: unknown, priority = 0): Promise<Job> {
    const { path, q } = await load(root, worldId);
    const job: Job = {
        id: randomUUID(),
        type, payload, priority,
        status: 'pending',
        attempts: 0,
        leaseUntil: 0,
        createdAt: Date.now(),
    };
    q.set(job.id, job);
    await persist(path, job);
    return job;
}

// Lease the best pending job (highest priority, then FIFO). Expired leases are revived on the way;
// ones that already burned MAX_ATTEMPTS are marked failed instead.
export async function next_job(root: string, worldId: string, leaseMs = LEASE_MS): Promise<Job | null> {
    const { path, q } = await load(root, worldId);
    const now = Date.now();
    let pick: Job | null = null;
    for (const j of q.values()) {
        if (j.status === 'leased' && j.leaseUntil <= now) {
            if (j.attempts >= MAX_ATTEMPTS) {
                j.status = 'failed';
                j.error = 'lease expired after max attempts';
                await persist(path, j);
                continue;
            }
            j.status = 'pending';
            j.leaseUntil = 0;
        }
        if (j.status !== 'pending') continue;
        if (!pick || j.priority > pick.priority || (j.priority === pick.priority && j.createdAt < pick.createdAt)) pick = j;
    }
    if (!pick) return null;
    pick.status = 'leased';
    pick.attempts += 1;
    pick.leaseUntil = now + leaseMs;
    await persist(path, pick);
    return pick;
}

// Apply an executor result. ok -> done; failure re-queues until MAX_ATTEMPTS, then failed.
// Returns null for unknown or already-terminal jobs.
export async function complete_job(root: string, worldId: string, id: string, ok: boolean, result?: unknown, error?: unknown): Promise<Job | null> {
    const { path, q } = await load(root, worldId);
    const job = q.get(id);
    if (!job || job.status === 'done' || job.status === 'failed') return null;

    const fail = (err: unknown) => {
        job.error = String(err);
        if (job.attempts >= MAX_ATTEMPTS) job.status = 'failed';
        else { job.status = 'pending'; job.leaseUntil = 0; }
    };

    if (!ok) {
        fail(error ?? 'unknown');
    } else {
        job.result = result;
        try {
            await appliers.get(job.type)?.(root, worldId, job);
            job.status = 'done';
        } catch (err) {
            fail(err); // result didn't validate or apply — retry like any failure
        }
    }
    await persist(path, job);
    return job;
}

// Retire pending jobs of a type that a newer event makes stale (e.g. a swipe re-judging the same
// exchange). Leased jobs are left alone — the executor already has them in flight.
export async function supersede_jobs(root: string, worldId: string, type: string, matches: (job: Job) => boolean): Promise<number> {
    const { path, q } = await load(root, worldId);
    let count = 0;
    for (const j of q.values()) {
        if (j.status !== 'pending' || j.type !== type || !matches(j)) continue;
        j.status = 'failed';
        j.error = 'superseded';
        await persist(path, j);
        count++;
    }
    return count;
}

// True when a pending or in-flight job of this type already matches — used to avoid enqueueing
// duplicates (e.g. a second catch-up for the same NPC while one is leased).
export async function has_active_job(root: string, worldId: string, type: string, matches: (job: Job) => boolean): Promise<boolean> {
    const { q } = await load(root, worldId);
    for (const j of q.values())
        if ((j.status === 'pending' || j.status === 'leased') && j.type === type && matches(j)) return true;
    return false;
}

// Test hook: forget in-memory state so the next call re-folds from disk, as a plugin restart would.
export function _dropCache(): void {
    queues.clear();
}
