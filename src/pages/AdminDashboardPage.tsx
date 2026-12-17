import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { updateRow, withRowType } from '../lib/query-result';
import type { EventRecord, EventStatus, Profile, UserGlobalRole } from '../types/database';

const GLOBAL_ROLE_OPTIONS: ReadonlyArray<{ value: UserGlobalRole; label: string }> = [
  { value: 'attendee', label: 'Asistente' },
  { value: 'organizer', label: 'Organizador' },
  { value: 'admin', label: 'Administrador' },
];

function isUserGlobalRole(value: string): value is UserGlobalRole {
  return value === 'attendee' || value === 'organizer' || value === 'admin';
}

function formatEventDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: 'numeric' });
}

function statusBadgeClass(status: EventStatus): string {
  switch (status) {
    case 'published':
      return 'bg-green-100 text-green-700';
    case 'paused':
      return 'bg-yellow-100 text-yellow-700';
    case 'finished':
      return 'bg-blue-100 text-blue-700';
    case 'cancelled':
      return 'bg-red-100 text-red-700';
    default:
      return 'bg-gray-100 text-gray-600';
  }
}

export default function AdminDashboardPage() {
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eventSearch, setEventSearch] = useState('');
  const [profileSearch, setProfileSearch] = useState('');
  const [roleChanges, setRoleChanges] = useState<Record<string, UserGlobalRole>>({});
  const [roleErrors, setRoleErrors] = useState<Record<string, string>>({});

  // Carga inicial: todos los eventos de la plataforma y todos los perfiles
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const [eventsResult, profilesResult] = await Promise.all([
        withRowType<EventRecord[]>(
          supabase.from('events').select('*').order('starts_at', { ascending: true })
        ),
        withRowType<Profile[]>(
          supabase.from('profiles').select('*').order('email', { ascending: true })
        ),
      ]);

      if (cancelled) return;

      if (eventsResult.error || profilesResult.error) {
        setLoadError('No se pudieron cargar los datos del panel. Intentá de nuevo.');
        setLoading(false);
        return;
      }

      setEvents(eventsResult.data ?? []);
      setProfiles(profilesResult.data ?? []);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const filteredEvents = useMemo(() => {
    const query = eventSearch.trim().toLowerCase();
    if (!query) return events;
    return events.filter(
      (event) =>
        event.title.toLowerCase().includes(query) || event.slug.toLowerCase().includes(query)
    );
  }, [events, eventSearch]);

  const filteredProfiles = useMemo(() => {
    const query = profileSearch.trim().toLowerCase();
    if (!query) return profiles;
    return profiles.filter(
      (profile) =>
        profile.email.toLowerCase().includes(query) ||
        (profile.full_name ?? '').toLowerCase().includes(query)
    );
  }, [profiles, profileSearch]);

  const handleRoleChange = async (profileId: string, newRole: UserGlobalRole) => {
    const previousRole = profiles.find((p) => p.id === profileId)?.global_role;

    setRoleErrors((prev) => {
      const next = { ...prev };
      delete next[profileId];
      return next;
    });
    // Cambio optimista: el select muestra el rol nuevo mientras se guarda
    setRoleChanges((prev) => ({ ...prev, [profileId]: newRole }));

    const { error } = await updateRow('profiles', { global_role: newRole }, { id: profileId });

    // Fin del estado pendiente: si falló, el select vuelve al rol guardado
    setRoleChanges((prev) => {
      const next = { ...prev };
      delete next[profileId];
      return next;
    });

    if (error) {
      setRoleErrors((prev) => ({
        ...prev,
        [profileId]: previousRole
          ? `No se pudo cambiar el rol; se mantuvo «${previousRole}».`
          : 'No se pudo cambiar el rol. Intentá de nuevo.',
      }));
      return;
    }

    setProfiles((prev) =>
      prev.map((p) => (p.id === profileId ? { ...p, global_role: newRole } : p))
    );
  };

  const handleRoleSelect = (event: ChangeEvent<HTMLSelectElement>, profileId: string) => {
    const value = event.target.value;
    if (isUserGlobalRole(value)) {
      void handleRoleChange(profileId, value);
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 space-y-8">
      <header>
        <h1 className="text-2xl font-bold text-gray-800">Panel de administración</h1>
        <p className="text-sm text-gray-500 mt-1">
          Todos los eventos de la plataforma y la gestión de roles globales.
        </p>
      </header>

      {/* S8a — Eventos globales de la plataforma */}
      <section>
        <div className="flex items-center justify-between gap-3 mb-3">
          <h2 className="text-lg font-semibold text-gray-800">Eventos de la plataforma</h2>
          {!loading && !loadError && (
            <span className="text-xs text-gray-500">{events.length} en total</span>
          )}
        </div>
        <input
          type="search"
          value={eventSearch}
          onChange={(e) => setEventSearch(e.target.value)}
          placeholder="Buscar por título o slug…"
          aria-label="Buscar eventos por título o slug"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-4"
        />
        {loading ? (
          <p className="text-sm text-gray-500">Cargando eventos…</p>
        ) : loadError ? (
          <p className="text-sm text-red-600">{loadError}</p>
        ) : filteredEvents.length === 0 ? (
          <p className="text-sm text-gray-500">
            {events.length === 0
              ? 'Todavía no hay eventos en la plataforma.'
              : 'Ningún evento coincide con la búsqueda.'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {filteredEvents.map((event) => (
              <article
                key={event.id}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-semibold text-gray-800">{event.title}</h3>
                  <span
                    className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap ${statusBadgeClass(
                      event.status
                    )}`}
                  >
                    {event.status}
                  </span>
                </div>
                <p className="text-xs text-gray-500 break-all">/{event.slug}</p>
                <p className="text-sm text-gray-600">{formatEventDate(event.starts_at)}</p>
                <p className="text-sm text-gray-600">{event.venue_name}</p>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm text-gray-600">Capacidad: {event.total_capacity}</p>
                  <Link
                    to="/organizador"
                    className="text-sm font-medium text-indigo-600 hover:underline"
                  >
                    Gestionar
                  </Link>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* S8b — Gestión de global_role en profiles */}
      <section>
        <h2 className="text-lg font-semibold text-gray-800 mb-1">Usuarios y roles</h2>
        <p className="text-xs text-gray-500 mb-3">
          Cambiar un usuario a organizer le da acceso al panel de gestión.
        </p>
        <input
          type="search"
          value={profileSearch}
          onChange={(e) => setProfileSearch(e.target.value)}
          placeholder="Buscar por email o nombre…"
          aria-label="Buscar usuarios por email o nombre"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-4"
        />
        {loading ? (
          <p className="text-sm text-gray-500">Cargando usuarios…</p>
        ) : loadError ? (
          <p className="text-sm text-red-600">{loadError}</p>
        ) : filteredProfiles.length === 0 ? (
          <p className="text-sm text-gray-500">
            {profiles.length === 0
              ? 'No hay usuarios registrados.'
              : 'Ningún usuario coincide con la búsqueda.'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {filteredProfiles.map((profile) => (
              <article
                key={profile.id}
                className="border border-gray-200 rounded-xl p-4 bg-white space-y-2"
              >
                <div>
                  <p className="font-medium text-gray-800 break-all">{profile.email}</p>
                  <p className="text-sm text-gray-600">{profile.full_name ?? '—'}</p>
                </div>
                <div>
                  <label
                    htmlFor={`global-role-${profile.id}`}
                    className="block text-xs font-medium text-gray-700 mb-1"
                  >
                    Rol global
                  </label>
                  <select
                    id={`global-role-${profile.id}`}
                    value={roleChanges[profile.id] ?? profile.global_role}
                    onChange={(e) => handleRoleSelect(e, profile.id)}
                    disabled={profile.id in roleChanges}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
                  >
                    {GLOBAL_ROLE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  {roleErrors[profile.id] && (
                    <p className="text-xs text-red-600 mt-1">{roleErrors[profile.id]}</p>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
