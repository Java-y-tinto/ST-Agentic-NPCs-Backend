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