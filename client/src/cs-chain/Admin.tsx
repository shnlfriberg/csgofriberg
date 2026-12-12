import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errMsg } from '../api/client';
import { topicLabel } from './types';
import './style.css';
interface Reason {
  value: string | number;
  source?: string;
  evidence?: { source: string; label: string }[];
}
interface Person {
  key: string;
  ids: number[];
  names: string[];
  facts: Record<string, Reason>;
}
interface Topic {
  key: string;
  atoms: string[];
  enabled: boolean;
  members: string[];
  added: string[];
  removed: string[];
}
interface Decision {
  person: string;
  field: string;
  playerId: number;
  note: string;
}
interface Options {
  disabled: string[];
  decisions: Decision[];
}
interface Catalog {
  revision: number;
  options: Options;
  people: Person[];
  topics: Topic[];
  versions: { revision: number; version: string; created_at: number }[];
  conflicts: { person: string; field: string; values: { id: number; value: number }[] }[];
}
const base = '/admin/cs-chain';
export default function Admin() {
  const { t } = useTranslation(),
    [catalog, setCatalog] = useState<Catalog | null>(null),
    [opts, setOpts] = useState<Options>({ disabled: [], decisions: [] }),
    [ops, setOps] = useState<Record<string, number>>({}),
    [selected, setSelected] = useState('champion'),
    [under, setUnder] = useState(false),
    [version, setVersion] = useState(''),
    [busy, setBusy] = useState(false),
    [err, setErr] = useState('');
  const pollInFlight = useRef<object | null>(null);
  async function load() {
    const { data } = await api.get<Catalog>(base);
    setCatalog(data);
    setOpts(data.options);
  }
  useEffect(() => {
    let active = true;
    void load().catch((e) => setErr(errMsg(e)));
    const poll = () => {
      if (document.hidden || pollInFlight.current) return;
      const token = {};
      pollInFlight.current = token;
      void api
        .get(base + '/operations')
        .then((r) => {
          if (active) setOps(r.data);
        })
        .catch((e) => {
          if (active) setErr(errMsg(e));
        })
        .finally(() => {
          if (pollInFlight.current === token) pollInFlight.current = null;
        });
    };
    const onVisibilityChange = () => {
      if (!document.hidden) poll();
    };
    poll();
    const timer = window.setInterval(poll, 5000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      pollInFlight.current = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);
  async function action(name: 'preview' | 'publish' | 'rollback') {
    if (!catalog) return;
    setBusy(true);
    setErr('');
    try {
      const { data } = await api.post(base + '/' + name, {
        revision: catalog.revision,
        ...(name === 'rollback' ? { version } : { options: opts }),
      });
      if (name === 'preview') setCatalog(data);
      else await load();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  const topics = catalog?.topics.filter((t) => !under || t.members.length < 30) ?? [],
    topic = topics.find((t) => t.key === selected) ?? topics[0];
  const people = new Map(catalog?.people.map((p) => [p.key, p]));
  return (
    <div className="chain-admin">
      {err && <p role="alert">{err}</p>}
      <section className="card">
        <h3>{t('chain.ops')}</h3>
        <dl>
          {Object.entries(ops).map(([k, v]) => (
            <div key={k}>
              <dt>{t('chain.' + k)}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </section>
      {catalog && (
        <>
          <section className="card">
            <h3>{t('chain.audit')}</h3>
            <label>
              <input type="checkbox" checked={under} onChange={(e) => setUnder(e.target.checked)} />{' '}
              {t('chain.under')}
            </label>
            <p>
              <select
                aria-label={t('chain.catalog')}
                value={topic?.key ?? ''}
                onChange={(e) => setSelected(e.target.value)}
              >
                {topics.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.enabled ? '✓ ' : ''}
                    {topicLabel(t, p.key)} · {p.members.length}
                  </option>
                ))}
              </select>
            </p>
            {topic && (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={!opts.disabled.includes(topic.key)}
                    onChange={(e) =>
                      setOpts({
                        ...opts,
                        disabled: e.target.checked
                          ? opts.disabled.filter((k) => k !== topic.key)
                          : [...opts.disabled, topic.key],
                      })
                    }
                  />{' '}
                  {t('chain.enabled')}
                </label>
                <details>
                  <summary>{t('chain.candidates', { n: topic.members.length })}</summary>
                  <ul>
                    {topic.members.map((key) => {
                      const p = people.get(key);
                      return (
                        p && (
                          <li key={key}>
                            <strong>{p.names.join(' / ')}</strong>
                            {topic.atoms.map((a) => {
                              const f = p.facts[a];
                              return (
                                f && (
                                  <div key={a}>
                                    {topicLabel(t, a)} · {f.value}{' '}
                                    {f.source && (
                                      <a href={f.source} target="_blank" rel="noreferrer">
                                        {t('chain.evidence')}
                                      </a>
                                    )}
                                    {f.evidence?.map((e) => (
                                      <a key={e.source + e.label} href={e.source} target="_blank" rel="noreferrer">
                                        {' '}
                                        {e.label}
                                      </a>
                                    ))}
                                  </div>
                                )
                              );
                            })}
                          </li>
                        )
                      );
                    })}
                  </ul>
                </details>
                {(['added', 'removed'] as const).map((k) => (
                  <details key={k}>
                    <summary>
                      {t('chain.' + k)} · {topic[k].length}
                    </summary>
                    {topic[k].map((p) => people.get(p)?.names[0]).join(' · ')}
                  </details>
                ))}
              </>
            )}
          </section>
          <section className="card">
            <h3>{t('chain.conflicts')}</h3>
            {catalog.conflicts.map((c) => {
              const p = people.get(c.person),
                d = opts.decisions.find((d) => d.person === c.person && d.field === c.field);
              const update = (next?: Decision) =>
                setOpts({
                  ...opts,
                  decisions: [
                    ...opts.decisions.filter((d) => d.person !== c.person || d.field !== c.field),
                    ...(next ? [next] : []),
                  ],
                });
              return (
                <div key={c.person + c.field}>
                  <p>
                    {p?.names.join(' / ')} ·{' '}
                    {t(c.field === 'champion' ? 'chain.champion' : 'chain.major', { v: 'N' })}
                  </p>
                  <select
                    aria-label={t('chain.review')}
                    value={d?.playerId ?? ''}
                    onChange={(e) =>
                      update(
                        e.target.value
                          ? {
                              person: c.person,
                              field: c.field,
                              playerId: Number(e.target.value),
                              note: d?.note ?? '',
                            }
                          : undefined,
                      )
                    }
                  >
                    <option value="">{t('chain.review')}</option>
                    {c.values.map((v) => (
                      <option key={v.id} value={v.id}>
                        {p?.names[p.ids.indexOf(v.id)]} · {v.value}
                      </option>
                    ))}
                  </select>
                  {d && (
                    <input
                      aria-label={t('chain.reason')}
                      placeholder={t('chain.reason')}
                      value={d.note}
                      onChange={(e) => update({ ...d, note: e.target.value })}
                    />
                  )}
                </div>
              );
            })}
          </section>
          <div className="chain-actions">
            {(['preview', 'publish'] as const).map((k) => (
              <button
                className="btn"
                key={k}
                disabled={busy || opts.decisions.some((d) => !d.note.trim())}
                onClick={() => void action(k)}
              >
                {t('chain.' + k)}
              </button>
            ))}
          </div>
          <section className="card">
            <h3>
              {t('chain.version')} · {catalog.revision}
            </h3>
            <select value={version} onChange={(e) => setVersion(e.target.value)}>
              <option value="">—</option>
              {catalog.versions.map((v) => (
                <option key={v.revision} value={v.version}>
                  #{v.revision} · {new Date(Number(v.created_at)).toLocaleString()}
                </option>
              ))}
            </select>{' '}
            <button className="btn" disabled={busy || !version} onClick={() => void action('rollback')}>
              {t('chain.rollback')}
            </button>
          </section>
        </>
      )}
    </div>
  );
}
