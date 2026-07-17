export class NpcError extends Error {
    constructor(public code: 'INVALID_ID', message: string) {
        super(message)
        this.name = 'NpcError'
    }
 }