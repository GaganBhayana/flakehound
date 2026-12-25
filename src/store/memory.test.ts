import { createMemoryStore } from './memory.ts';
import { resultStoreContract } from './contract.ts';

resultStoreContract('memory store', async () => createMemoryStore());
