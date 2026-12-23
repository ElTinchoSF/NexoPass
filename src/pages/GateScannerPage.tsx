import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { supabase } from '../lib/supabase';
import { updateRow, withRowType } from '../lib/query-result';
import { useAuth } from '../hooks/useAuth';
import {
  clearSyncedScans,
  enqueueOfflineScan,
  getEventSnapshot,
  getLocalTicketByToken,
  getPendingScans,
  markLocalTicketUsed,
  saveEventSnapshot,
  type SnapshotTicket,
} from '../lib/offlineScannerDb';
import type {
  EventRecord,
  SpecialGuestPerks,
  TicketCategory,
  TicketRecord,
} from '../types/database';
import type {
  OfflineScanEntry,
  SyncOfflineScansRequest,
  SyncOfflineScansResponse,
} from '../types/api';

const CAMERA_ELEMENT_ID = 'gate-scanner-camera';

type VerdictTone = 'green' | 'yellow' | 'red';

interface ScanVerdict {
  tone: VerdictTone;
  title: string;
  holderName?: string;
  category?: TicketCategory;
  detail?: string;
  perks: string[];
  usedAtLabel?: string;
}

interface SyncSummary {
  syncedCount: number;
  conflicts: SyncOfflineScansResponse['conflicts'];
}

/** Hora local HH:MM a partir de un ISO. */
function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
}

/** Etiqueta legible de la categoría de la entrada. */
function categoryLabel(category: TicketCategory): string {
  switch (category) {
    case 'paid':
      return 'Pagada';
    case 'guest':
      return 'Invitada';
    case 'special_guest':
      return 'Invitado Especial';
  }
}

/**
 * Chip de categoría en el overlay de escaneo: colores sólidos y opacos, legibles
 * sobre los tres tonos del fondo (verde / amarillo / rojo) y en pantalla de celular.
 * `guest` (blanco) y `special_guest` (violeta con anillo blanco y estrellas) son
 * inconfundibles entre sí, incluso en sol o de noche en la puerta.
 */
function categoryChipClass(category: TicketCategory): string {
  switch (category) {
    case 'paid':
      return 'bg-slate-900 text-white ring-1 ring-white/60 text-lg px-4 py-1';
    case 'guest':
      return 'bg-white text-slate-900 ring-2 ring-slate-900/40 text-lg px-4 py-1';
    case 'special_guest':
      return 'bg-purple-600 text-white ring-4 ring-white text-2xl px-6 py-2';
  }
}

/** Líneas de perks para `special_guest` (tragos, caché y notas). */
function perkLines(perks: SpecialGuestPerks, category: TicketCategory): string[] {
  if (category !== 'special_guest') return [];
  const lines: string[] = [];
  if (typeof perks.free_drinks === 'number' && typeof perks.drinks_redeemed === 'number') {
    lines.push(`Tragos gratis: ${perks.free_drinks} (restan ${perks.free_drinks - perks.drinks_redeemed})`);
  }
  if (typeof perks.cache_amount === 'number' && perks.cache_amount > 0) {
    lines.push(`Caché: $${perks.cache_amount}`);
  }
  if (perks.notes) {
    lines.push(perks.notes);
  }
  return lines;
}

/** Token abreviado para mostrar en el resumen de conflictos. */
function shortToken(token: string): string {
  return token.length > 12 ? `${token.slice(0, 8)}…` : token;
}

/** Identificador estable del dispositivo (crea y persiste uno si no existe). */
function getDeviceId(): string {
  const KEY = 'gate-scanner-device-id';
  const existing = localStorage.getItem(KEY);
  if (existing) return existing;
  const fresh = crypto.randomUUID();
  localStorage.setItem(KEY, fresh);
  return fresh;
}

/** Insignia compacta Online/Offline. */
function StatusBadge({ online }: { online: boolean }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-3 py-1 text-sm font-bold ${
        online ? 'bg-green-600 text-white' : 'bg-red-600 text-white'
      }`}
    >
      {online ? 'Online' : 'Offline'}
    </span>
  );
}

/** Contador compacto para la barra de estado. */
function CountBadge({ label, value }: { label: string; value: number }) {
  return (
    <span className="inline-flex items-center rounded-full bg-gray-800 px-3 py-1 text-sm font-semibold text-gray-100">
      {label}: {value}
    </span>
  );
}

/** Overlay a pantalla completa con el resultado del escaneo. */
function FeedbackOverlay({
  verdict,
  onDismiss,
}: {
  verdict: ScanVerdict;
  onDismiss: () => void;
}) {
  const backgroundClass =
    verdict.tone === 'green'
      ? 'bg-green-600 text-white'
      : verdict.tone === 'yellow'
        ? 'bg-yellow-400 text-black'
        : 'bg-red-600 text-white';
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onDismiss}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onDismiss();
      }}
      className={`fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 p-6 text-center ${backgroundClass}`}
    >
      <p className="text-5xl font-black uppercase tracking-wide">{verdict.title}</p>
      {verdict.holderName && <p className="text-4xl font-bold">{verdict.holderName}</p>}
      {verdict.category && (
        <span
          className={`inline-flex items-center gap-2 rounded-full font-black uppercase tracking-wide shadow-lg ${categoryChipClass(verdict.category)}`}
        >
          {verdict.category === 'special_guest' && <span aria-hidden="true">★</span>}
          {categoryLabel(verdict.category)}
          {verdict.category === 'special_guest' && <span aria-hidden="true">★</span>}
        </span>
      )}
      {verdict.detail && <p className="text-xl font-medium">{verdict.detail}</p>}
      {verdict.usedAtLabel && (
        <p className="text-xl font-medium">Ingreso anterior: {verdict.usedAtLabel}</p>
      )}
      {verdict.perks.map((line, index) => (
        <p key={`${index}-${line}`} className="text-lg font-medium">
          {line}
        </p>
      ))}
      <p className="mt-6 text-sm opacity-80">Tocá para cerrar</p>
    </div>
  );
}

/** Escáner de puerta: validación local-first con snapshot IndexedDB y cola offline. */
export default function GateScannerPage() {
  const { user, globalRole, loading: authLoading } = useAuth();
  const { eventId: rawEventId } = useParams<{ eventId: string }>();
  const eventId = rawEventId ?? '';

  const [access, setAccess] = useState<'checking' | 'granted' | 'denied'>('checking');
  const [event, setEvent] = useState<EventRecord | null>(null);

  const [isOnline, setIsOnline] = useState<boolean>(() => navigator.onLine);
  const [snapshotRows, setSnapshotRows] = useState<SnapshotTicket[]>([]);
  const [cachedCount, setCachedCount] = useState(0);
  const [pendingCount, setPendingCount] = useState(0);

  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [snapshotMessage, setSnapshotMessage] = useState<string | null>(null);

  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const [manualToken, setManualToken] = useState('');
  const [nameQuery, setNameQuery] = useState('');

  const [verdict, setVerdict] = useState<ScanVerdict | null>(null);

  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncSummary, setSyncSummary] = useState<SyncSummary | null>(null);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const lastScanRef = useRef<{ token: string; at: number } | null>(null);
  const handleScanRef = useRef<(token: string) => void>(() => undefined);

  // Refresco de contadores de caché y de cola pendiente
  const refreshCounts = useCallback(async () => {
    const [rows, pending] = await Promise.all([getEventSnapshot(eventId), getPendingScans()]);
    setSnapshotRows(rows);
    setCachedCount(rows.length);
    setPendingCount(pending.length);
  }, [eventId]);

  // Estado Online/Offline del navegador
  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  // Control de acceso: admin global, creador del evento o staff co_organizer/collaborator
  useEffect(() => {
    if (authLoading || !user) return;
    if (!eventId) {
      setAccess('denied');
      return;
    }
    let cancelled = false;

    (async () => {
      const { data: events, error: eventError } = await withRowType<EventRecord[]>(
        supabase.from('events').select('*').eq('id', eventId)
      );
      if (cancelled) return;
      const fetched = events?.[0];
      if (eventError || !fetched) {
        setAccess('denied');
        return;
      }
      setEvent(fetched);
      if (globalRole === 'admin' || fetched.created_by === user.id) {
        setAccess('granted');
        return;
      }
      const { data: staffRows, error: staffError } = await withRowType<Array<{ staff_role: string }>>(
        supabase
          .from('event_staff')
          .select('staff_role')
          .eq('event_id', eventId)
          .eq('user_id', user.id)
      );
      if (cancelled) return;
      const allowed =
        !staffError &&
        (staffRows ?? []).some(
          (row) => row.staff_role === 'co_organizer' || row.staff_role === 'collaborator'
        );
      setAccess(allowed ? 'granted' : 'denied');
    })();

    return () => {
      cancelled = true;
    };
  }, [authLoading, user, eventId, globalRole]);

  // Carga inicial del snapshot local una vez concedido el acceso
  useEffect(() => {
    if (access !== 'granted') return;
    void refreshCounts();
  }, [access, refreshCounts]);

  // Cierre automático del overlay de feedback (~5 s)
  useEffect(() => {
    if (!verdict) return;
    const timer = window.setTimeout(() => setVerdict(null), 5000);
    return () => window.clearTimeout(timer);
  }, [verdict]);

  // Limpieza de la cámara al desmontar (nunca dejar la cámara encendida)
  useEffect(() => {
    return () => {
      const scanner = scannerRef.current;
      scannerRef.current = null;
      if (scanner) {
        // Si `start()` aún no resolvió, el guard de `startCamera` la detiene al resolver.
        scanner.stop().catch(() => undefined);
      }
    };
  }, []);

  const showVerdict = useCallback((next: ScanVerdict) => {
    setVerdict(next);
  }, []);

  // Validación local-first contra el snapshot de IndexedDB
  const handleScan = useCallback(
    async (rawToken: string) => {
      // Los QR de TicketCard codifican JSON {"t":"<qr_token>","s":"<firma>"} y el
      // snapshot/indexa por qr_token crudo. Si el valor viene en JSON, extraemos
      // "t"; también acepta el token crudo (input manual y búsqueda por nombre).
      let qrToken = rawToken.trim();
      if (qrToken.startsWith('{')) {
        try {
          const parsed = JSON.parse(qrToken) as { t?: unknown };
          if (typeof parsed.t === 'string' && parsed.t.trim()) {
            qrToken = parsed.t.trim();
          }
        } catch {
          /* no era JSON válido: se usa tal cual */
        }
      }
      if (!qrToken) return;

      const last = lastScanRef.current;
      const nowMs = Date.now();
      if (last && last.token === qrToken && nowMs - last.at < 2000) return;
      lastScanRef.current = { token: qrToken, at: nowMs };

      const ticket = await getLocalTicketByToken(qrToken);
      if (!ticket) {
        showVerdict({
          tone: 'red',
          title: 'Entrada no encontrada',
          detail: 'Verificá el código o buscá por nombre.',
          perks: [],
        });
        await refreshCounts();
        return;
      }

      if (ticket.status === 'pending' || ticket.status === 'cancelled' || ticket.status === 'refunded') {
        showVerdict({
          tone: 'red',
          title: 'Entrada inválida/cancelada',
          holderName: ticket.holder_full_name,
          category: ticket.category,
          perks: [],
        });
        await refreshCounts();
        return;
      }

      if (ticket.used_at) {
        showVerdict({
          tone: 'red',
          title: 'Ya ingresó',
          holderName: ticket.holder_full_name,
          category: ticket.category,
          usedAtLabel: formatTime(ticket.used_at),
          perks: [],
        });
        await refreshCounts();
        return;
      }

      if (ticket.valid_until && new Date(ticket.valid_until) < new Date()) {
        showVerdict({
          tone: 'yellow',
          title: 'Pase fuera de horario límite',
          holderName: ticket.holder_full_name,
          category: ticket.category,
          detail: 'No se marcó el ingreso: el staff decide si permite el paso.',
          perks: [],
        });
        await refreshCounts();
        return;
      }

      const nowIso = new Date().toISOString();
      showVerdict({
        tone: 'green',
        title: 'Ingreso válido',
        holderName: ticket.holder_full_name,
        category: ticket.category,
        perks: perkLines(ticket.perks, ticket.category),
      });

      if (navigator.onLine) {
        const { error } = await updateRow(
          'tickets',
          { status: 'used', used_at: nowIso },
          { id: ticket.id }
        );
        await markLocalTicketUsed(qrToken, nowIso);
        if (error) {
          const entry: OfflineScanEntry = {
            local_scan_id: crypto.randomUUID(),
            qr_token: qrToken,
            scanned_at: nowIso,
            device_id: getDeviceId(),
            local_result: 'valid',
          };
          await enqueueOfflineScan(entry);
        }
      } else {
        await markLocalTicketUsed(qrToken, nowIso);
        const entry: OfflineScanEntry = {
          local_scan_id: crypto.randomUUID(),
          qr_token: qrToken,
          scanned_at: nowIso,
          device_id: getDeviceId(),
          local_result: 'valid',
        };
        await enqueueOfflineScan(entry);
      }

      await refreshCounts();
    },
    [refreshCounts, showVerdict]
  );

  useEffect(() => {
    handleScanRef.current = (token: string) => {
      void handleScan(token);
    };
  }, [handleScan]);

  // Precarga del snapshot desde Supabase
  const handlePreload = async () => {
    setSnapshotLoading(true);
    setSnapshotError(null);
    setSnapshotMessage(null);
    try {
      const { data, error } = await withRowType<TicketRecord[]>(
        supabase.from('tickets').select('*').eq('event_id', eventId)
      );
      if (error) throw new Error(error.message);
      const rows: SnapshotTicket[] = (data ?? []).map((t) => ({
        id: t.id,
        event_id: t.event_id,
        holder_full_name: t.holder_full_name,
        category: t.category,
        status: t.status,
        qr_token: t.qr_token,
        qr_signature: t.qr_signature,
        valid_until: t.valid_until,
        perks: t.perks,
        used_at: t.used_at,
      }));
      await saveEventSnapshot(eventId, rows);
      await refreshCounts();
      setSnapshotMessage(`${rows.length} entradas en caché`);
    } catch {
      setSnapshotError('No se pudieron precargar las entradas. Intentá de nuevo.');
    } finally {
      setSnapshotLoading(false);
    }
  };

  // Cámara html5-qrcode
  const startCamera = async () => {
    if (scannerRef.current?.isScanning) return;
    setCameraError(null);
    try {
      const scanner = new Html5Qrcode(CAMERA_ELEMENT_ID);
      scannerRef.current = scanner;
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 250, height: 250 } },
        (decodedText) => {
          handleScanRef.current(decodedText);
        },
        () => {
          // Errores de decodificación frame a frame: se ignoran a propósito.
        }
      );
      if (scannerRef.current !== scanner) {
        // Se desmontó el componente mientras arrancaba la cámara: apagarla.
        await scanner.stop().catch(() => undefined);
        return;
      }
      setCameraOn(true);
    } catch {
      scannerRef.current = null;
      setCameraOn(false);
      setCameraError('No se pudo iniciar la cámara. Usá la validación manual.');
    }
  };

  const stopCamera = async () => {
    const scanner = scannerRef.current;
    try {
      if (scanner && scanner.isScanning) {
        await scanner.stop();
      }
    } catch {
      // El estado local igual se restablece abajo.
    }
    setCameraOn(false);
  };

  // Sincronización de la cola offline
  const runSync = useCallback(async () => {
    setSyncError(null);
    setSyncNotice(null);
    setSyncing(true);
    try {
      const scans = await getPendingScans();
      if (scans.length === 0) {
        setSyncNotice('Sin escaneos pendientes');
        return;
      }
      const request: SyncOfflineScansRequest = { event_id: eventId, scans };
      const { data, error } = await supabase.functions.invoke<SyncOfflineScansResponse>(
        'sync-offline-scans',
        { method: 'POST', body: request }
      );
      if (error || !data) {
        setSyncError('No se pudo sincronizar. Los escaneos siguen en cola.');
        return;
      }
      await clearSyncedScans();
      setSyncSummary({ syncedCount: data.synced_count, conflicts: data.conflicts });
      await refreshCounts();
    } catch {
      setSyncError('No se pudo sincronizar. Los escaneos siguen en cola.');
    } finally {
      setSyncing(false);
    }
  }, [eventId, refreshCounts]);

  // Auto-sincronización al recuperar la conexión (solo si hay escaneos pendientes)
  useEffect(() => {
    const handleOnline = () => {
      void (async () => {
        const pending = await getPendingScans();
        if (pending.length > 0) {
          await runSync();
        }
      })();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [runSync]);

  // Búsqueda por nombre sobre el snapshot en caché
  const nameResults = useMemo(() => {
    const query = nameQuery.trim().toLowerCase();
    if (query.length < 2) return [];
    return snapshotRows
      .filter((row) => row.holder_full_name.toLowerCase().includes(query))
      .slice(0, 8);
  }, [nameQuery, snapshotRows]);

  if (authLoading || (access === 'checking' && user !== null)) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-950 text-white">
        <p className="text-lg">Cargando puerta…</p>
      </div>
    );
  }

  if (user === null) {
    return <Navigate to="/" replace />;
  }

  if (access === 'denied') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-950 px-6 text-center text-white">
        <p className="text-2xl font-bold">No tenés acceso a la puerta de este evento.</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-950 text-white">
      {/* Barra de estado */}
      <header className="sticky top-0 z-40 space-y-3 border-b border-gray-800 bg-gray-950 px-4 py-3">
        <h1 className="text-xl font-bold">{event ? event.title : 'Escáner de puerta'}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge online={isOnline} />
          <CountBadge label="En caché" value={cachedCount} />
          <CountBadge label="Pendientes" value={pendingCount} />
        </div>
      </header>

      <main className="mx-auto max-w-2xl space-y-6 px-4 py-6">
        {/* Instrucción principal */}
        {!verdict && (
          <div className="rounded-2xl border-2 border-dashed border-gray-700 p-8 text-center">
            <p className="text-4xl font-black tracking-widest">ESCANEÁ</p>
            <p className="mt-2 text-gray-300">Alineá el código QR de la entrada con la cámara.</p>
          </div>
        )}

        {/* Snapshot */}
        <section className="space-y-2 rounded-2xl bg-gray-900 p-4">
          <button
            type="button"
            onClick={handlePreload}
            disabled={snapshotLoading}
            className="min-h-12 w-full rounded-xl bg-indigo-600 px-4 py-3 text-lg font-semibold disabled:opacity-60"
          >
            {snapshotLoading ? 'Precargando…' : 'Precargar entradas (Snapshot)'}
          </button>
          {snapshotMessage && <p className="text-sm text-green-400">{snapshotMessage}</p>}
          {snapshotError && <p className="text-sm text-red-400">{snapshotError}</p>}
        </section>

        {/* Cámara */}
        <section className="space-y-3 rounded-2xl bg-gray-900 p-4">
          <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-black">
            <div id={CAMERA_ELEMENT_ID} className="absolute inset-0" />
            {!cameraOn && (
              <div className="absolute inset-0 flex items-center justify-center text-gray-400">
                Cámara apagada
              </div>
            )}
          </div>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => void startCamera()}
              disabled={cameraOn}
              className="min-h-12 flex-1 rounded-xl bg-green-700 px-4 py-3 text-lg font-semibold disabled:opacity-50"
            >
              Iniciar cámara
            </button>
            <button
              type="button"
              onClick={() => void stopCamera()}
              disabled={!cameraOn}
              className="min-h-12 flex-1 rounded-xl bg-gray-700 px-4 py-3 text-lg font-semibold disabled:opacity-50"
            >
              Detener cámara
            </button>
          </div>
          {cameraError && <p className="text-sm text-red-400">{cameraError}</p>}
        </section>

        {/* Validación manual */}
        <section className="space-y-3 rounded-2xl bg-gray-900 p-4">
          <h2 className="text-lg font-semibold">Validación manual</h2>
          <div className="flex gap-2">
            <input
              type="text"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="Código qr_token"
              aria-label="Código qr_token"
              className="min-h-12 flex-1 rounded-xl border border-gray-700 bg-gray-800 px-3 text-lg text-white"
            />
            <button
              type="button"
              onClick={() => {
                handleScanRef.current(manualToken);
                setManualToken('');
              }}
              className="min-h-12 rounded-xl bg-indigo-600 px-6 text-lg font-semibold"
            >
              Validar
            </button>
          </div>

          <input
            type="search"
            value={nameQuery}
            onChange={(e) => setNameQuery(e.target.value)}
            placeholder="Buscar por nombre…"
            aria-label="Buscar por nombre"
            className="min-h-12 w-full rounded-xl border border-gray-700 bg-gray-800 px-3 text-lg text-white"
          />
          {nameQuery.trim().length >= 2 && (
            <div className="space-y-2">
              {nameResults.length === 0 ? (
                <p className="text-sm text-gray-400">Sin coincidencias en la caché local.</p>
              ) : (
                nameResults.map((row) => (
                  <button
                    key={row.qr_token}
                    type="button"
                    onClick={() => handleScanRef.current(row.qr_token)}
                    className="min-h-12 w-full rounded-xl border border-gray-700 bg-gray-800 px-4 py-3 text-left text-lg"
                  >
                    <span className="font-semibold">{row.holder_full_name}</span>
                    <span className="ml-2 text-sm text-gray-400">{categoryLabel(row.category)}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </section>

        {/* Sincronización */}
        <section className="space-y-3 rounded-2xl bg-gray-900 p-4">
          <button
            type="button"
            onClick={() => void runSync()}
            disabled={syncing}
            className="min-h-12 w-full rounded-xl bg-sky-700 px-4 py-3 text-lg font-semibold disabled:opacity-60"
          >
            {syncing ? 'Sincronizando…' : 'Sincronizar ahora'}
          </button>
          {syncNotice && <p className="text-sm text-gray-300">{syncNotice}</p>}
          {syncError && <p className="text-sm text-red-400">{syncError}</p>}
          {syncSummary && (
            <div className="rounded-xl bg-gray-800 p-4 text-sm">
              <p className="text-base font-semibold">
                Sincronizados: {syncSummary.syncedCount} · Conflictos: {syncSummary.conflicts.length}
              </p>
              {syncSummary.conflicts.map((conflict) => (
                <div key={conflict.qr_token} className="mt-2 border-t border-gray-700 pt-2">
                  <p className="font-mono">{shortToken(conflict.qr_token)}</p>
                  {conflict.reason && <p className="text-gray-300">Motivo: {conflict.reason}</p>}
                  {conflict.first_used_at && (
                    <p className="text-gray-300">
                      Primer ingreso: {formatTime(conflict.first_used_at)}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </main>

      {verdict && <FeedbackOverlay verdict={verdict} onDismiss={() => setVerdict(null)} />}
    </div>
  );
}
