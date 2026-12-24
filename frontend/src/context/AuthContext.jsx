import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchCurrentUser,
  loginShopkeeper,
  loginWithGoogleToken,
  logoutShopkeeper,
  registerShopkeeper,
  registerWithGoogleToken,
} from '../services/api.js';
import { clearCsrfToken, setCsrfToken } from '../services/tokenStorage.js';
import { createSingleFlightLogout } from '../utils/paymentBalance.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [shop, setShop] = useState(null);
  const [isInitializing, setIsInitializing] = useState(true);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const logoutRunnerRef = useRef(null);

  if (!logoutRunnerRef.current) {
    logoutRunnerRef.current = createSingleFlightLogout({
      callLogoutApi: logoutShopkeeper,
      onStart: () => setIsLoggingOut(true),
      onComplete: () => {
        clearCsrfToken();
        setUser(null);
        setShop(null);
        setSessionError('');
        setIsLoggingOut(false);
      },
    });
  }

  const restoreSession = useCallback(async () => {
    setIsInitializing(true);
    try {
      const data = await fetchCurrentUser();
      if (data?.csrfToken) setCsrfToken(data.csrfToken);
      setUser(data.user);
      setShop(data.shop);
      setSessionError('');
    } catch (error) {
      setUser(null);
      setShop(null);
      if (error.status === 401 || error.status === 404) {
        clearCsrfToken();
        setSessionError('');
      } else {
        setSessionError(error.message || 'Unable to verify session right now.');
      }
    } finally {
      setIsInitializing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;

    const init = async () => {
      try {
        const data = await fetchCurrentUser();
        if (!active) return;
        if (data?.csrfToken) setCsrfToken(data.csrfToken);
        setUser(data.user);
        setShop(data.shop);
        setSessionError('');
      } catch (error) {
        if (!active) return;
        setUser(null);
        setShop(null);
        if (error.status === 401 || error.status === 404) {
          clearCsrfToken();
          setSessionError('');
        } else {
          setSessionError(
            error.message || 'Unable to verify session right now.'
          );
        }
      } finally {
        if (active) setIsInitializing(false);
      }
    };

    init();
    return () => {
      active = false;
    };
  }, []);

  const login = useCallback(async ({ email, password }) => {
    const data = await loginShopkeeper({ email, password });
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    setUser(data.user);
    setShop(data.shop);
    setSessionError('');
    return data;
  }, []);

  const loginWithGoogle = useCallback(async (idToken) => {
    const data = await loginWithGoogleToken(idToken);
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    setUser(data.user);
    setShop(data.shop);
    setSessionError('');
    return data;
  }, []);

  const registerWithGoogle = useCallback(
    async ({ idToken, shopName, shopPhone, address }) => {
      const data = await registerWithGoogleToken({
        idToken,
        shopName,
        shopPhone,
        address,
      });
      if (data?.csrfToken) setCsrfToken(data.csrfToken);
      setUser(data.user);
      setShop(data.shop);
      setSessionError('');
      return data;
    },
    []
  );

  const updateAuthState = useCallback((nextUser, nextShop) => {
    if (nextUser) setUser(nextUser);
    if (nextShop) setShop(nextShop);
  }, []);

  const register = useCallback(async (payload) => {
    const data = await registerShopkeeper(payload);
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    setUser(data.user);
    setShop(data.shop);
    setSessionError('');
    return data;
  }, []);

  const logout = useCallback(() => logoutRunnerRef.current(), []);

  const value = useMemo(
    () => ({
      user,
      shop,
      isAuthenticated: Boolean(user && shop),
      isInitializing,
      isLoggingOut,
      sessionError,
      login,
      loginWithGoogle,
      registerWithGoogle,
      updateAuthState,
      register,
      logout,
      restoreSession,
    }),
    [
      user,
      shop,
      isInitializing,
      isLoggingOut,
      sessionError,
      login,
      loginWithGoogle,
      registerWithGoogle,
      updateAuthState,
      register,
      logout,
      restoreSession,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
