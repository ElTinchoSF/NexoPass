import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { supabase } from '../lib/supabase';

/** Traduce los mensajes comunes de GoTrue a mensajes claros en español. */
function translateError(message: string): string {
  const m = message.toLowerCase();
  if (m.includes('invalid login')) return 'Email o contraseña incorrectos.';
  if (m.includes('already registered')) return 'Ese email ya está registrado. Probá iniciar sesión.';
  if (m.includes('password')) return 'La contraseña debe tener al menos 6 caracteres.';
  if (m.includes('email not confirmed')) return 'Confirmá tu email primero: te enviamos un enlace de confirmación.';
  if (m.includes('rate limit') || m.includes('too many')) return 'Demasiados intentos. Esperá un minuto y probá de nuevo.';
  if (m.includes('signups not allowed')) return 'Las altas están deshabilitadas temporalmente.';
  return message;
}

/**
 * Pantalla de acceso/cuenta (/login): Google (signInWithOAuth) o
 * Email + Contraseña con pestañas "Iniciar sesión" / "Crear cuenta".
 * La redirección respeta ?from=… y, si no hay from, usa /organizador.
 */
export default function AuthPage() {
  const { signInWithGoogle } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const from = searchParams.get('from') || '/organizador';

  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      if (mode === 'login') {
        const { data, error: err } = await supabase.auth.signInWithPassword({ email, password });
        if (err) {
          setError(translateError(err.message));
          return;
        }
        if (data.session) navigate(from, { replace: true });
      } else {
        const { data, error: err } = await supabase.auth.signUp({ email, password });
        if (err) {
          setError(translateError(err.message));
          return;
        }
        if (data.session) {
          navigate(from, { replace: true });
        } else {
          setInfo('¡Casi listo! Te enviamos un email de confirmación. Confirmá el enlace y volvé a iniciar sesión.');
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (next: 'login' | 'signup') => {
    setMode(next);
    setError(null);
    setInfo(null);
  };

  return (
    <div className="max-w-md mx-auto px-4 py-10">
      <div className="text-center mb-6">
        <img
          src={`${import.meta.env.BASE_URL}nexopass-icon.png`}
          alt="NexoPass"
          width={48}
          height={48}
          className="mx-auto mb-3 h-12 w-12"
        />
        <h1 className="text-2xl font-bold text-gray-800">
          {mode === 'login' ? 'Iniciar sesión en NexoPass' : 'Crear tu cuenta NexoPass'}
        </h1>
        <p className="text-sm text-gray-500 mt-1">
          Comprá, recuperá y controlá entradas sin fricción.
        </p>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-6 space-y-4">
        <button
          type="button"
          onClick={() => signInWithGoogle(from)}
          className="w-full py-3 rounded-lg border border-slate-700 bg-slate-800 font-medium text-slate-100 hover:bg-slate-700 transition-colors"
        >
          Continuar con Google
        </button>

        <div className="flex items-center gap-3 text-xs text-gray-400">
          <span className="flex-1 border-t border-gray-200" />
          o con email
          <span className="flex-1 border-t border-gray-200" />
        </div>

        {/* Pestañas */}
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-gray-100 p-1">
          <button
            type="button"
            onClick={() => switchMode('login')}
            className={`py-2 rounded-md text-sm font-medium transition-colors ${
              mode === 'login' ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-400'
            }`}
          >
            Iniciar sesión
          </button>
          <button
            type="button"
            onClick={() => switchMode('signup')}
            className={`py-2 rounded-md text-sm font-medium transition-colors ${
              mode === 'signup' ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-400'
            }`}
          >
            Crear cuenta
          </button>
        </div>

        <form onSubmit={submit} className="space-y-3">
          <div>
            <label htmlFor="auth-email" className="block text-sm font-medium text-gray-700 mb-1">
              Email
            </label>
            <input
              id="auth-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="tu@email.com"
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm"
            />
          </div>
          <div>
            <label htmlFor="auth-password" className="block text-sm font-medium text-gray-700 mb-1">
              Contraseña
            </label>
            <input
              id="auth-password"
              type="password"
              required
              minLength={6}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Mínimo 6 caracteres"
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm"
            />
          </div>

          {error && (
            <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </p>
          )}
          {info && (
            <p className="text-sm text-cyan-800 bg-cyan-50 border border-cyan-200 rounded-lg px-3 py-2">
              {info}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full py-3 rounded-lg bg-gradient-to-r from-indigo-600 to-cyan-600 text-white font-semibold hover:from-indigo-700 hover:to-cyan-700 transition-colors disabled:opacity-60"
          >
            {busy
              ? 'Un momento…'
              : mode === 'login'
                ? 'Iniciar sesión'
                : 'Crear cuenta'}
          </button>
        </form>

        <p className="text-center text-sm text-gray-500">
          {mode === 'login' ? '¿No tenés cuenta? ' : '¿Ya tenés cuenta? '}
          <button
            type="button"
            onClick={() => switchMode(mode === 'login' ? 'signup' : 'login')}
            className="text-indigo-600 font-medium hover:underline"
          >
            {mode === 'login' ? 'Creala acá' : 'Iniciá sesión'}
          </button>
        </p>
      </div>

      <p className="text-center text-sm text-gray-500 mt-4">
        <Link to="/" className="text-indigo-600 font-medium hover:underline">
          ← Volver al inicio
        </Link>
      </p>
    </div>
  );
}