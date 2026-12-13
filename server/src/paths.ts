import path from 'node:path';

export const serverRoot = path.resolve(__dirname, __filename.endsWith('.ts') ? '..' : '../../..');
export const projectRoot = path.dirname(serverRoot);
