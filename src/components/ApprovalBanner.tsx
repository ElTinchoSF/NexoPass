import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PartyPopper, X } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { supabase } from '../lib/supabase';
import { updateRow, withRowType } from '../lib/query-result';

/**
 * Banner único de bienvenida de organizador: se muestra cuando el usuario
 * tiene una solicitud 'approved' con approval_seen_at IS NULL. Ambos botones
 * marcan approval_seen_at para que no vuelva a aparecer.
 */
export default function ApprovalBanner() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [requestId, setRequestId] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);

  const loadUnseen = useCallback(async () => {
    if (!user) {
      setVisible(false);
      return;
    }
    const { data } = await withRowType<Array<{ id: string }>>(
      supabase
        .from('organizer_requests')
        .select('id, approval_seen_at')
        .eq('user_id', user.id)
        .eq('status', 'approved')
        .is('approval_seen_at', null)
        .order('created_at', { ascending: false })
        .limit(1)
    );
    if (data && data.length === 1) {
      setRequestId(data[0].id);
      setVisible(true);
    }
  }, [user]);

  useEffect(() => {
    void loadUnseen();
    const onFocus = () => {
      void loadUnseen();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadUnseen]);

  const markSeen = async (): Promise<void> => {
    if (!requestId) return;
    const { error } = await updateRow(
      'organizer_requests',
      { approval_seen_at: new Date().toISOString() },
      { id: requestId }
    );
    if (error) console.error('mark approval_seen_at:', error);
    setVisible(false);
  };

  if (!visible) return null;

  return (
    <div className="fixed inset-x-0 bottom-0 z-50 p-4">
      <div className="mx-auto max-w-3xl rounded-2xl border border-cyan-400/50 bg-slate-900 p-5 shadow-2xl shadow-indigo-500/30">
        <div className="flex items-start gap-3">
          <span className="rounded-full bg-gradient-to-r from-indigo-500 to-cyan-500 p-2 text-white">
            <PartyPopper size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-lg font-bold text-white">¡Ya tenés permisos de Organizador!</p>
            <p className="mt-1 text-sm text-slate-300">
              Ya podés crear y gestionar tus eventos desde Soy Organizador.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  void markSeen().then(() => navigate('/organizador'));
                }}
                className="rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 px-4 py-2 text-sm font-semibold text-white transition-colors hover:from-indigo-600 hover:to-cyan-600"
              >
                Ir a Soy Organizador
              </button>
              <button
                type="button"
                onClick={() => void markSeen()}
                className="rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800"
              >
                Cerrar
              </button>
            </div>
          </div>
          <button
            type="button"
            aria-label="Cerrar aviso"
            onClick={() => void markSeen()}
            className="rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-800 hover:text-white"
          >
            <X size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}