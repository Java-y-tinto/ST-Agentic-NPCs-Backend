// interface to handle partial NPC updates.

import { NpcTier } from "../types/Tier";

export interface UpdateNpcParams {
    name?: string;
    coreTraits?: string;
    backstory?: string;
    tier?: NpcTier;
    triggers?: string[];
    enabled?: boolean;
    location?: string | null;
    activity?: string | null;
    stats?: Record<string, unknown>;
}
