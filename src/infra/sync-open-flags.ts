// FlushFileBuffers requires write access on Windows, including when flushing a
// directory after publication. Reopen existing entries without creating or truncating them.
export const SYNC_OPEN_FLAGS = process.platform === 'win32' ? 'r+' : 'r';
