export interface TransferProgress { received: number; total?: number }
export type Progress = (message: string, transfer?: TransferProgress) => void;
export type Mode = 'phone' | 'tablet';
export class ServiceError extends Error {}
export interface Source { uri: string; name: string; localPath?: string }
export interface CacheEntry { id: string; source: Source; fingerprint: string; bytes: number; lastAccess: number; sha256: string }
export function aborted(signal?: AbortSignal): void { signal?.throwIfAborted(); }
export function cancelled(): Error { return new DOMException('操作已取消', 'AbortError'); }
export function isCancelled(error: unknown): boolean { return error instanceof Error && error.name === 'AbortError'; }
export function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
