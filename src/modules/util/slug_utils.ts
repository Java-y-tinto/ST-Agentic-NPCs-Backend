import {join} from 'path'
import { NpcError } from '../../classes/NpcError';


const SLUG = /^[a-z0-9-]+$/;
// Sanitizes the input. Little Bobby Tables you have no power here! 
export function assertSlugs(...segments: string[]): void {
    for (const s of segments) {
        if (!SLUG.test(s)) throw new NpcError('INVALID_ID', `Invalid id segment: "${s}"`);
    }
}
 
export function agentDir(rootDirectory: string, worldId: string, id: string): string {
    return join(rootDirectory, 'npc-engine', 'worlds', worldId, 'agents', id);
}
