import type { PriceEntry, SourceId } from '../pricing/types.ts';
export interface PriceSource { id: SourceId; fetch(): Promise<PriceEntry[]> }
