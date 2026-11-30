import Dexie, { type Table } from "dexie";
import type { LogRecord, LostTallyOutboxOperation, LostTallyRecord, OutboxOperation } from "./types";

const MIGRATION_KEY = "localStorageMigration.v1";
const LEGACY_STORAGE_KEY = "daily-data-logger.records.v1";

class LoggerDatabase extends Dexie {
  entries!: Table<LogRecord, string>;
  lostTallies!: Table<LostTallyRecord, string>;
  lostTallyOutbox!: Table<LostTallyOutboxOperation, string>;
  outbox!: Table<OutboxOperation, string>;
  metadata!: Table<{ key: string; value: string }, string>;

  constructor() {
    super("daily-data-logger");
    this.version(1).stores({
      entries: "id, workspaceId, date, updatedAt, syncState, deletedAt",
      outbox: "operationId, entryId, workspaceId, createdAt",
      metadata: "key",
    });
    this.version(2).stores({
      entries: "id, workspaceId, date, updatedAt, syncState, deletedAt",
      lostTallies: "id, tallyNo, createdAt, foundAt",
      outbox: "operationId, entryId, workspaceId, createdAt",
      metadata: "key",
    });
    this.version(3).stores({
      entries: "id, workspaceId, date, updatedAt, syncState, deletedAt",
      lostTallies: "id, tallyNo, createdAt, foundAt, workspaceId, syncState",
      lostTallyOutbox: "operationId, tallyId, workspaceId, createdAt",
      outbox: "operationId, entryId, workspaceId, createdAt",
      metadata: "key",
    });
  }
}

export const database = new LoggerDatabase();

export async function initializeDatabase(legacyRecords: LogRecord[], clearLegacyStorage = true): Promise<void> {
  await database.transaction("rw", database.entries, database.metadata, async () => {
    const migrated = await database.metadata.get(MIGRATION_KEY);
    if (migrated) return;

    if (legacyRecords.length && await database.entries.count() === 0) {
      await database.entries.bulkAdd(legacyRecords.map((record) => ({
        ...record,
        updatedAt: record.updatedAt || record.createdAt,
        workspaceId: null,
        serverVersion: null,
        syncState: "local",
        deletedAt: null,
      })));
    }

    await database.metadata.put({ key: MIGRATION_KEY, value: new Date().toISOString() });
  });
  if (clearLegacyStorage) localStorage.removeItem(LEGACY_STORAGE_KEY);
}

export async function listRecords(workspaceId: string | null): Promise<LogRecord[]> {
  return (await database.entries.toArray())
    .filter((record) => record.workspaceId === workspaceId && (!record.deletedAt || record.syncState === "conflict"))
    .sort((left, right) => right.date.localeCompare(left.date) || right.createdAt.localeCompare(left.createdAt));
}

export async function getRecord(recordId: string): Promise<LogRecord | undefined> {
  return database.entries.get(recordId);
}

export async function saveRecord(record: LogRecord, action: "upsert" | "delete" = "upsert"): Promise<LogRecord> {
  const saved = { ...record, syncState: record.workspaceId ? "pending" as const : "local" as const };
  await database.transaction("rw", database.entries, database.outbox, async () => {
    await database.entries.put(saved);
    if (!saved.workspaceId) return;

    const existing = await database.outbox.where("entryId").equals(saved.id).first();
    await database.outbox.put({
      operationId: existing?.operationId ?? crypto.randomUUID(),
      entryId: saved.id,
      workspaceId: saved.workspaceId,
      action,
      expectedVersion: existing?.expectedVersion ?? saved.serverVersion,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });
  });
  return saved;
}

export async function removeLocalRecord(recordId: string): Promise<void> {
  await database.transaction("rw", database.entries, database.outbox, async () => {
    await database.entries.delete(recordId);
    const operation = await database.outbox.where("entryId").equals(recordId).first();
    if (operation) await database.outbox.delete(operation.operationId);
  });
}

export async function replaceLocalRecords(records: LogRecord[], lostTallies: LostTallyRecord[] = []): Promise<void> {
  await database.transaction("rw", database.entries, database.lostTallies, database.outbox, database.lostTallyOutbox, async () => {
    const allRecords = await database.entries.toArray();
    const localIds = new Set(allRecords.filter((record) => record.workspaceId === null).map((record) => record.id));
    const ids = [...localIds];
    if (ids.length) await database.entries.bulkDelete(ids);
    if (records.length) {
      await database.entries.bulkPut(records.map((record) => ({
        ...record,
        workspaceId: null,
        serverVersion: null,
        syncState: "local",
        deletedAt: null,
        conflictSnapshot: null,
      })));
    }
    const localLostTallies = (await database.lostTallies.toArray()).filter((record) => !record.workspaceId);
    if (localLostTallies.length) {
      await database.lostTallies.bulkDelete(localLostTallies.map((record) => record.id));
    }
    if (lostTallies.length) {
      await database.lostTallies.bulkPut(lostTallies.map((record) => ({
        ...record,
        workspaceId: null,
        updatedAt: record.updatedAt ?? record.createdAt,
        serverVersion: null,
        syncState: "local",
        conflictSnapshot: null,
      })));
    }
    const localOperations = await database.outbox.toArray();
    const obsolete = localOperations.filter((operation) => localIds.has(operation.entryId));
    if (obsolete.length) await database.outbox.bulkDelete(obsolete.map((operation) => operation.operationId));
    const localTallyIds = new Set(localLostTallies.map((record) => record.id));
    const localTallyOperations = await database.lostTallyOutbox.toArray();
    const obsoleteTallyOperations = localTallyOperations.filter((operation) => localTallyIds.has(operation.tallyId));
    if (obsoleteTallyOperations.length) {
      await database.lostTallyOutbox.bulkDelete(obsoleteTallyOperations.map((operation) => operation.operationId));
    }
  });
}

function normalizeLostTally(record: LostTallyRecord): LostTallyRecord {
  return {
    ...record,
    workspaceId: record.workspaceId ?? null,
    updatedAt: record.updatedAt ?? record.createdAt,
    serverVersion: record.serverVersion ?? null,
    syncState: record.syncState ?? "local",
    conflictSnapshot: record.conflictSnapshot ?? null,
  };
}

export async function listLostTallies(workspaceId: string | null = null): Promise<LostTallyRecord[]> {
  return (await database.lostTallies.toArray())
    .map(normalizeLostTally)
    .filter((record) => record.workspaceId === workspaceId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function saveLostTally(record: LostTallyRecord): Promise<void> {
  const saved = normalizeLostTally({
    ...record,
    updatedAt: new Date().toISOString(),
    syncState: record.workspaceId ? "pending" : "local",
  });
  await database.transaction("rw", database.lostTallies, database.lostTallyOutbox, async () => {
    if (!record.foundAt) {
      const activeDuplicate = (await database.lostTallies.toArray())
        .map(normalizeLostTally)
        .find((existing) => existing.workspaceId === saved.workspaceId &&
          existing.tallyNo === saved.tallyNo && !existing.foundAt && existing.id !== saved.id);
      if (activeDuplicate) {
        throw new Error(`Tally No ${record.tallyNo} is already marked as lost.`);
      }
    }
    await database.lostTallies.put(saved);
    if (!saved.workspaceId) return;

    const existing = await database.lostTallyOutbox.where("tallyId").equals(saved.id).first();
    await database.lostTallyOutbox.put({
      operationId: existing?.operationId ?? crypto.randomUUID(),
      tallyId: saved.id,
      workspaceId: saved.workspaceId,
      expectedVersion: existing?.expectedVersion ?? saved.serverVersion ?? null,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });
  });
}

export async function localLostTallyCount(): Promise<number> {
  return (await database.lostTallies.toArray())
    .filter((record) => !record.workspaceId).length;
}

export async function copyLocalLostTalliesToWorkspace(workspaceId: string): Promise<{ copied: number; skipped: number }> {
  const localRecords = await listLostTallies(null);
  let copied = 0;
  let skipped = 0;
  for (const record of localRecords) {
    const marker = `workspaceLostTallyCopy:${workspaceId}:${record.id}`;
    await database.transaction("rw", database.lostTallies, database.lostTallyOutbox, database.metadata, async () => {
      if (await database.metadata.get(marker)) return;
      const activeDuplicate = !record.foundAt && (await database.lostTallies.toArray()).some((existing) =>
        existing.workspaceId === workspaceId && existing.tallyNo === record.tallyNo && !existing.foundAt);
      if (activeDuplicate) {
        skipped += 1;
        return;
      }

      const copy: LostTallyRecord = normalizeLostTally({
        ...record,
        id: crypto.randomUUID(),
        workspaceId,
        updatedAt: new Date().toISOString(),
        serverVersion: null,
        syncState: "pending",
        conflictSnapshot: null,
      });
      await database.lostTallies.put(copy);
      await database.lostTallyOutbox.put({
        operationId: crypto.randomUUID(),
        tallyId: copy.id,
        workspaceId,
        expectedVersion: null,
        createdAt: new Date().toISOString(),
      });
      await database.metadata.put({ key: marker, value: copy.id });
      copied += 1;
    });
  }
  return { copied, skipped };
}

export async function pendingLostTallyCount(workspaceId: string): Promise<number> {
  return database.lostTallyOutbox.where("workspaceId").equals(workspaceId).count();
}

export async function conflictedLostTallyCount(workspaceId: string): Promise<number> {
  return (await database.lostTallies.toArray()).filter((record) =>
    record.workspaceId === workspaceId && record.syncState === "conflict").length;
}

export async function reconcileLostTallyConflict(
  record: LostTallyRecord,
  choice: "local" | "server",
): Promise<void> {
  if (!record.workspaceId) throw new Error("The conflicted Lost Tally has no workspace.");
  const workspaceId = record.workspaceId;
  await database.transaction("rw", database.lostTallies, database.lostTallyOutbox, async () => {
    const queued = await database.lostTallyOutbox.where("tallyId").equals(record.id).first();
    if (choice === "server") {
      if (record.conflictSnapshot) {
        await database.lostTallies.put(record.conflictSnapshot);
      } else {
        await database.lostTallies.delete(record.id);
      }
      if (queued) await database.lostTallyOutbox.delete(queued.operationId);
      return;
    }

    const serverVersion = record.conflictSnapshot?.serverVersion ?? null;
    const updated = normalizeLostTally({
      ...record,
      updatedAt: new Date().toISOString(),
      serverVersion,
      syncState: "pending",
      conflictSnapshot: null,
    });
    await database.lostTallies.put(updated);
    if (queued) {
      await database.lostTallyOutbox.put({
        ...queued,
        expectedVersion: serverVersion,
        createdAt: new Date().toISOString(),
        error: undefined,
      });
    } else {
      await database.lostTallyOutbox.put({
        operationId: crypto.randomUUID(),
        tallyId: updated.id,
        workspaceId,
        expectedVersion: serverVersion,
        createdAt: new Date().toISOString(),
      });
    }
  });
}

export async function localRecordCount(): Promise<number> {
  return (await database.entries.toArray()).filter((record) => record.workspaceId === null && !record.deletedAt).length;
}

export async function copyLocalRecordsToWorkspace(workspaceId: string): Promise<number> {
  const localRecords = await listRecords(null);
  let copied = 0;
  for (const record of localRecords) {
    const newId = crypto.randomUUID();
    const copy: LogRecord = {
      ...record,
      id: newId,
      updatedAt: new Date().toISOString(),
      items: record.items.map((item) => ({ ...item, id: crypto.randomUUID() })),
      workspaceId,
      serverVersion: null,
      syncState: "pending",
      deletedAt: null,
      conflictSnapshot: null,
    };
    const marker = `workspaceCopy:${workspaceId}:${record.id}`;
    await database.transaction("rw", database.entries, database.outbox, database.metadata, async () => {
      if (await database.metadata.get(marker)) return;
      await database.entries.put(copy);
      await database.outbox.put({
        operationId: crypto.randomUUID(),
        entryId: copy.id,
        workspaceId,
        action: "upsert",
        expectedVersion: null,
        createdAt: new Date().toISOString(),
      });
      await database.metadata.put({ key: marker, value: copy.id });
      copied += 1;
    });
  }
  return copied;
}

export async function pendingCount(workspaceId: string): Promise<number> {
  return database.outbox.where("workspaceId").equals(workspaceId).count();
}

export async function conflictedCount(workspaceId: string): Promise<number> {
  return (await database.entries.toArray()).filter((record) =>
    record.workspaceId === workspaceId && record.syncState === "conflict").length;
}

export async function getMetadata(key: string): Promise<string | undefined> {
  return (await database.metadata.get(key))?.value;
}

export async function setMetadata(key: string, value: string): Promise<void> {
  await database.metadata.put({ key, value });
}
