import { useEffect, useState } from 'react';
import { api } from './api.js';

export default function Dashboard() {
  const [stats, setStats] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const load = () => api('/stats').then(setStats).catch((e) => setError(e.message));
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, []);

  return (
    <section>
      <h1>Dashboard</h1>
      <div className="card big">
        <span>Leads today</span>
        <strong>{stats ? stats.leadsToday : '...'}</strong>
      </div>
      <p className="muted">
        The daily summary is sent by the scheduler. Sending it from here is turned off because the app has no sign-in.
      </p>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
