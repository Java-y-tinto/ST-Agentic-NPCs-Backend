// Information about an NPC. Hydrates each data entry in the frontend
export interface NpcRecord {
    id: string; name: string; 
    tier: string;
    coreTraits: string;
    backstory: string; 
    location: string | null;
    triggers: string[];
    stats: Record<string, unknown>;
}