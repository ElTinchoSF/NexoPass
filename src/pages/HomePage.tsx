import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import type { EventRecord } from '../types/database';

export default function HomePage() {
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    supabase
      .from('events')
      .select('*')
      .eq('status', 'published')
      .order('starts_at', { ascending: true })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('HomePage fetch error:', error);
        }
        setEvents(data ?? []);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const formatDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleDateString('es-ES', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    } catch {
      return iso;
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-8 space-y-6">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-gray-800 mb-2">Eventos disponibles</h1>
        <p className="text-gray-600">
          Compra tus entradas para eventos de salsa y bachata. Cada entrada incluye un QR individual por asistente.
        </p>
      </div>

      {loading ? (
        <div className="text-center py-10 text-gray-500">Cargando eventos...</div>
      ) : events.length === 0 ? (
        <div className="text-center py-10 text-gray-500">
          No hay eventos publicados en este momento.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {events.map((event) => (
            <article
              key={event.id}
              className="bg-white rounded-xl border border-gray-200 shadow-sm p-5 hover:shadow-md transition"
            >
              <h3 className="text-lg font-bold text-gray-800 mb-1">{event.title}</h3>
              <p className="text-sm text-gray-500 mb-3">
                {event.venue_name} · {formatDate(event.starts_at)}
              </p>
              <Link
                to={`/evento/${event.slug}`}
                className="w-full py-3 bg-indigo-600 text-white rounded-lg font-medium hover:bg-indigo-700 transition-colors text-center"
              >
                Ver detalle y comprar
              </Link>
            </article>
          ))}
        </div>
      )}

      <div className="pt-6 border-t border-gray-200 text-center">
        <p className="text-sm text-gray-600 mb-3">
          ¿Ya compraste antes?{' '}
          <Link to="/mis-entradas" className="text-indigo-600 font-medium hover:underline">
            Recuperar mis entradas
          </Link>
        </p>
      </div>
    </div>
  );
}
