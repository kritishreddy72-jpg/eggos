import React, { useState, useEffect, useRef } from 'react';
import { AuthContext } from './useAuth';
import { parseResponse } from '../utils/api';

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(() => localStorage.getItem('egg_trade_token') || null);
  const [loading, setLoading] = useState(() => Boolean(localStorage.getItem('egg_trade_token')));
  const skipNextVerifyRef = useRef(false);

  // Check current session on mount / token change
  useEffect(() => {
    if (skipNextVerifyRef.current) {
      skipNextVerifyRef.current = false;
      return;
    }

    if (!token) {
      return;
    }

    let cancelled = false;

    async function checkAuth() {
      try {
        const res = await fetch('/api/auth/me', {
          headers: {
            Authorization: `Bearer ${token}`
          }
        });
        if (cancelled) return;

        if (res.ok) {
          const data = await parseResponse(res);
          if (!cancelled) setUser(data.user);
        } else if (res.status === 401) {
          // Only clear token when explicitly unauthorized/expired
          localStorage.removeItem('egg_trade_token');
          setToken(null);
          setUser(null);
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Auth verification failed:', err);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    checkAuth();

    return () => {
      cancelled = true;
    };
  }, [token]);

  const login = async (identifier, password, role) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password, role })
    });

    const data = await parseResponse(res);
    localStorage.setItem('egg_trade_token', data.token);
    skipNextVerifyRef.current = true;
    setToken(data.token);
    setUser(data.user);
    setLoading(false);
    return data.user;
  };

  const register = async (userData) => {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(userData)
    });

    const data = await parseResponse(res);
    localStorage.setItem('egg_trade_token', data.token);
    skipNextVerifyRef.current = true;
    setToken(data.token);
    setUser(data.user);
    setLoading(false);
    return data.user;
  };

  const logout = () => {
    localStorage.removeItem('egg_trade_token');
    setToken(null);
    setUser(null);
    setLoading(false);
  };

  return (
    <AuthContext.Provider value={{ user, token, loading, login, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
}
