import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { SpecialGuestPerks, TicketCategory, TicketStatus } from '../types/database';
import type { OfflineScanEntry } from '../types/api';

/** Fila del snapshot local de una entrada (solo los campos que la puerta necesita). */
export interface SnapshotTicket {
  id: string;
  event_id: string;
  holder_full_name: string;
  category: TicketCategory;
  status: TicketStatus;
  qr_token: string;
  qr_signature: string;
  valid_until: string | null;
  perks: SpecialGuestPerks;
  used_at: string | null;
}

/** Esquema tipado de IndexedDB para el escáner de puerta. */
interface GateScannerSchema extends DBSchema {
  tickets_snapshot: {
    key: string;
    value: SnapshotTicket;
    indexes: { event_id: string };
  };
  pending_scans: {
    key: string;
    value: OfflineScanEntry;
  };
}

const DB_NAME = 'gate-scanner-db';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<GateScannerSchema>> | null = null;

/** Abre (una sola vez) la base IndexedDB del escáner con sus dos stores. */
function getDb(): Promise<IDBPDatabase<GateScannerSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<GateScannerSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        const snapshotStore = db.createObjectStore('tickets_snapshot', { keyPath: 'qr_token' });
        snapshotStore.createIndex('event_id', 'event_id');
        db.createObjectStore('pending_scans', { keyPath: 'local_scan_id' });
      },
    });
  }
  return dbPromise;
}

/** Reemplaza el snapshot de un evento (borra sus filas y guarda las nuevas) en una transacción. */
export async function saveEventSnapshot(eventId: string, tickets: SnapshotTicket[]): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('tickets_snapshot', 'readwrite');
  const store = tx.store;
  const existingKeys = await store.index('event_id').getAllKeys(eventId);
  await Promise.all(existingKeys.map((key) => store.delete(key)));
  await Promise.all(tickets.map((ticket) => store.put(ticket)));
  await tx.done;
}

/** Devuelve la entrada local por `qr_token`, o `undefined` si no está en el snapshot. */
export async function getLocalTicketByToken(qrToken: string): Promise<SnapshotTicket | undefined> {
  const db = await getDb();
  return db.get('tickets_snapshot', qrToken);
}

/** Devuelve todas las filas del snapshot de un evento (contador de caché y búsqueda por nombre). */
export async function getEventSnapshot(eventId: string): Promise<SnapshotTicket[]> {
  const db = await getDb();
  return db.getAllFromIndex('tickets_snapshot', 'event_id', eventId);
}

/** Marca `used_at` en la fila local (no-op si el token no existe en el snapshot). */
export async function markLocalTicketUsed(qrToken: string, usedAtIso: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('tickets_snapshot', 'readwrite');
  const ticket = await tx.store.get(qrToken);
  if (ticket) {
    await tx.store.put({ ...ticket, used_at: usedAtIso });
  }
  await tx.done;
}

/** Encola un escaneo offline para sincronizarlo más tarde. */
export async function enqueueOfflineScan(entry: OfflineScanEntry): Promise<void> {
  const db = await getDb();
  await db.put('pending_scans', entry);
}

/** Devuelve todos los escaneos pendientes de sincronizar. */
export async function getPendingScans(): Promise<OfflineScanEntry[]> {
  const db = await getDb();
  return db.getAll('pending_scans');
}

/** Borra los escaneos indicados; sin `ids` limpia toda la cola `pending_scans`. */
export async function clearSyncedScans(ids?: string[]): Promise<void> {
  const db = await getDb();
  if (ids === undefined) {
    await db.clear('pending_scans');
    return;
  }
  const tx = db.transaction('pending_scans', 'readwrite');
  await Promise.all(ids.map((id) => tx.store.delete(id)));
  await tx.done;
}
