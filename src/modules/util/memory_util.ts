// Append memory records to an NPC's stream with the standard framing (id, gt, wt, last_access).
import { join } from 'path';
import { appendFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { agentDir, assertSlugs } from './slug_utils';
import { withFileLock } from './fs_util';

export interface MemoryDraft {
    type: string;
    text: string;
    importance: number;
    cites?: string[];
    exchange?: string;   // swipe supersession key (perception records only)
}

export async function append_memories(
    rootDirectory: string,
    worldId: string,
    npcId: string,
    drafts: MemoryDraft[],
    timeGt: string,
): Promise<(MemoryDraft & { id: string })[]> {
    assertSlugs(worldId, npcId);
    const wt = Math.floor(Date.now() / 1000);
    const records = drafts.map(d => ({
        id: `m-${randomUUID()}`,
        type: d.type,
        gt: timeGt,
        wt,
        text: d.text,
        importance: d.importance,
        ...(d.cites ? { cites: d.cites } : {}),
        ...(d.exchange ? { exchange: d.exchange } : {}),
        last_access: wt,
    }));
    const memPath = join(agentDir(rootDirectory, worldId, npcId), 'memories.jsonl');
    // Leading \n guards against a hand-edited file missing its trailing newline; blanks are filtered on read
    await withFileLock(memPath, () => appendFile(memPath, '\n' + records.map(r => JSON.stringify(r) + '\n').join('')));
    return records;
}
