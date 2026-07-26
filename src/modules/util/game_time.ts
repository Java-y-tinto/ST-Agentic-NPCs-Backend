// Game time (§6.2): "d3 14:05" strings over total minutes since d1 00:00. The world clock in
// world.json moves by exchanges (+MINUTES_PER_EXCHANGE per distinct player message) and by
// explicit POST /advance. NPCs are never simulated against it — catch-up reads it lazily.
import { join } from 'path';
import { readFile, writeFile } from 'fs/promises';
import { assertSlugs } from './slug_utils';
import { withFileLock } from './fs_util';

export const MINUTES_PER_EXCHANGE = 5; // §11 default
export const DEFAULT_GT = 'd1 08:00';

export function gtToMinutes(gt: string): number {
    const m = /^d(\d+)\s+(\d{1,2}):(\d{2})$/.exec(gt ?? '');
    if (!m) return 0;
    return ((Number(m[1]) - 1) * 24 + Number(m[2])) * 60 + Number(m[3]);
}

export function minutesToGt(total: number): string {
    const t = Math.max(0, Math.round(total));
    const pad = (n: number) => (n < 10 ? '0' : '') + n;
    return `d${Math.floor(t / 1440) + 1} ${pad(Math.floor((t % 1440) / 60))}:${pad(t % 60)}`;
}

// "2d 3h 45m" (any subset, any order) or a plain minutes number -> minutes; null when nothing parses
export function parseAdvance(spec: unknown): number | null {
    if (typeof spec === 'number') return Number.isFinite(spec) && spec > 0 ? Math.round(spec) : null;
    if (typeof spec !== 'string') return null;
    const re = /(\d+)\s*([dhm])/gi;
    let m: RegExpExecArray | null;
    let minutes = 0;
    while ((m = re.exec(spec)) !== null) {
        const unit = m[2].toLowerCase();
        minutes += Number(m[1]) * (unit === 'd' ? 1440 : unit === 'h' ? 60 : 1);
    }
    return minutes > 0 ? minutes : null;
}

export async function read_world_time(rootDirectory: string, worldId: string): Promise<string> {
    assertSlugs(worldId);
    try {
        const world = JSON.parse(await readFile(join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json'), 'utf-8'));
        return world.time_gt ?? DEFAULT_GT;
    } catch {
        return DEFAULT_GT;
    }
}

// Advance the world clock; returns the new gt. Throws ENOENT for an unscaffolded world.
export async function advance_world_time(rootDirectory: string, worldId: string, minutes: number): Promise<string> {
    assertSlugs(worldId);
    const worldPath = join(rootDirectory, 'npc-engine', 'worlds', worldId, 'world.json');
    return withFileLock(worldPath, async () => {
        const world = JSON.parse(await readFile(worldPath, 'utf-8'));
        world.time_gt = minutesToGt(gtToMinutes(world.time_gt ?? DEFAULT_GT) + minutes);
        await writeFile(worldPath, JSON.stringify(world, null, 2));
        return world.time_gt as string;
    });
}
