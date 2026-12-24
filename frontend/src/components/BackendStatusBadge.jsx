import { useEffect, useState } from 'react';
import { checkBackendHealth } from '../services/api.js';

export function BackendStatusBadge({ compact = false }) {
  const [status, setStatus] = useState('checking');
  const [database, setDatabase] = useState('');

  useEffect(() => {
    let active = true;

    const verifyHealth = async () => {
      try {
        const data = await checkBackendHealth();
        if (!active) return;
        setDatabase(data.database || 'unknown');
        setStatus('connected');
      } catch {
        if (!active) return;
        setDatabase('');
        setStatus('disconnected');
      }
    };

    verifyHealth();
    return () => {
      active = false;
    };
  }, []);

  const label =
    status === 'checking'
      ? 'Checking API...'
      : status === 'connected'
        ? compact
          ? `API Online`
          : `Backend connected · DB: ${database}`
        : 'Backend unreachable';

  return (
    <div
      className={`health-badge ${status}`}
      title={
        status === 'connected'
          ? `Backend connected (database: ${database})`
          : label
      }
    >
      <span className="health-dot" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
