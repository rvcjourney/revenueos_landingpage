import { useEffect, useState } from 'react';
import { supabase } from '../supabaseClient.js';

// Tracks the current Supabase session and exposes it plus sign-out.
// `loading` is true only during the initial session check — after that,
// onAuthStateChange keeps `user` current for the lifetime of the app
// (sign-in, sign-out, token refresh all flow through the same listener).
export function useAuth() {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setLoading(false);
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
    });

    return () => listener.subscription.unsubscribe();
  }, []);

  return {
    session,
    user: session?.user || null,
    loading,
    signOut: () => supabase.auth.signOut(),
  };
}
