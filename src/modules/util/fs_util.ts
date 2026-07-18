import 'fs/promises'
import { access, writeFile } from 'fs/promises'
import 'path'


export async function createIfNotExists(filePath: string, content: string){
    try {
        // This errors if the file DOESN'T exist
        await access(filePath);
    } catch {
        await writeFile(filePath, content, 'utf-8')
    }
}

// Serialize writes per file: read-modify-write (state.json, importance rewrites) must not
// interleave with appends or other rewrites of the same file.
const fileLocks = new Map<string, Promise<unknown>>();
export function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const run = (fileLocks.get(filePath) ?? Promise.resolve()).then(fn, fn);
    fileLocks.set(filePath, run.then(() => undefined, () => undefined));
    return run;
}