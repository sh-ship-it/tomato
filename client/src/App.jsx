import React, { useEffect, useState } from 'react';

const demo = [
  ['API-first', 'Every core operation is available through the documented Express API.'],
  ['Safe dispatch', 'Database transactions, row locks, expiring offers, and capacity checks protect the hot path.'],
  ['Live tracking', 'Customers receive status, rider location, and ETA updates over SSE.']
];

export default function App() {
  const [health, setHealth] = useState('checking');
  useEffect(() => {
    fetch('/health')
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        setHealth(response.ok && data.ok === true ? 'online' : 'offline');
      })
      .catch(() => setHealth('offline'));
  }, []);
  return <main className="shell">
    <nav><div className="logo"><span>🍅</span> Tomato</div><a href="/docs">Open API docs</a></nav>
    <section className="hero"><div className="eyebrow">LAST-MILE DELIVERY CONTROL</div><h1>Fresh food.<br /><em>Fast riders.</em></h1><p>A small, reliable dispatch backend for orders, riders, payments, and live customer tracking.</p><div className="actions"><a className="button primary" href="/docs">Explore the API</a><span className={`health ${health}`}><i /> API {health}</span></div></section>
    <section className="cards">{demo.map(([title, copy]) => <article key={title}><div className="dot" /><h3>{title}</h3><p>{copy}</p></article>)}</section>
    <footer>Tomato delivery platform <span>•</span> Express + Postgres + React</footer>
  </main>;
}
