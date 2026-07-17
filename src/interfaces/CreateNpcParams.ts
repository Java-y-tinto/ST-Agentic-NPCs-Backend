import { NpcTier } from "../types/Tier";

export interface CreateNpcParams {
    rootDirectory: string;
    worldId: string;
    id: string; // NPC id is already slugged
    name: string;
    coreTraits: string; // Injected verbatim into the file
    backstory: string;
    tier: NpcTier;
    triggers: string[];
    location: string | null;
    stats?: Record<string, unknown>; // Stats are structured as key-value pair, but we don't know how long it is.
}