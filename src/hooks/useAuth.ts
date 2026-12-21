import { useState, useEffect, useCallback } from 'react';
import { User } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import { absoluteUrl } from '../lib/basename';
import type { Database } from '../types/database';

export type Profile = Database['public']['Tables']['profiles']['Row'];

interface AuthState {
  user: User | null;
  profile: Profile | null;
  globalRole: Database['public']['Tables']['profiles']['Row']['global_role'] | null;
  loading: boolean;
}

export function useAuth() {
  const [state, setState] = useState<AuthState>({
    user: null,
    profile: null,
    globalRole: null,
    loading: true,
  });

  const loadProfile = useCallback(async (userId: string | undefined) => {
    if (!userId) {
      setState((prev) => ({ ...prev, profile: null, globalRole: null, loading: false }));
      return;
    }
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single<Profile>();
    if (error || !data) {
      setState((prev) => ({ ...prev, profile: null, globalRole: null, loading: false }));
      return;
    }
    setState((prev) => ({
      ...prev,
      profile: data as Profile,
      globalRole: data.global_role,
      loading: false,
    }));
  }, []);

  const refreshProfile = useCallback(async () => {
    const { data } = await supabase.auth.getSession();
    if (data.session?.user) {
      await loadProfile(data.session.user.id);
    }
  }, [loadProfile]);

  useEffect(() => {
    let mounted = true;

    const initAuth = async () => {
      const { data } = await supabase.auth.getSession();
      if (mounted) {
        if (data.session?.user) {
          // No se apaga loading acá: loadProfile lo resuelve recién con el
          // perfil (y globalRole) cargados. Si se apagara antes, RoleGuard
          // vería user sin globalRole y redirigía al home en el primer render.
          setState((prev) => ({ ...prev, user: data.session?.user ?? null }));
          await loadProfile(data.session.user.id);
        } else {
          setState((prev) => ({ ...prev, user: null, loading: false }));
        }
      }
    };

    initAuth();

    // Al volver a la pestaña, refrescar el perfil: si un admin te acaba de
    // aprobar como organizador, el rol no queda trabado en 'attendee'.
    const onFocus = () => {
      void refreshProfile();
    };
    window.addEventListener('focus', onFocus);

    const { data: authListener } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!mounted) return;
      const user = session?.user ?? null;
      if (user) {
        // loading no se toca: lo resuelve loadProfile (ver initAuth)
        setState((prev) => ({ ...prev, user }));
        if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'SIGNED_OUT') {
          await loadProfile(user.id);
        }
      } else {
        setState((prev) => ({ ...prev, profile: null, globalRole: null, loading: false }));
      }
    });

    return () => {
      mounted = false;
      window.removeEventListener('focus', onFocus);
      authListener.subscription.unsubscribe();
    };
  }, [loadProfile, refreshProfile]);

  const signInWithGoogle = useCallback(async (redirectTo?: string) => {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        // URL absoluta respetando el base path del sitio (con base './' el
        // origin solo no incluye /NexoPass y el redirectTo quedaba cortado).
        redirectTo: absoluteUrl(redirectTo ?? '/mis-entradas'),
      },
    });
    if (error) {
      throw error;
    }
  }, []);

  const signOut = useCallback(async () => {
    const { error } = await supabase.auth.signOut();
    if (error) {
      throw error;
    }
    setState({ user: null, profile: null, globalRole: null, loading: false });
  }, []);

  return {
    user: state.user,
    profile: state.profile,
    globalRole: state.globalRole,
    loading: state.loading,
    signInWithGoogle,
    signOut,
    refreshProfile,
  };
}
