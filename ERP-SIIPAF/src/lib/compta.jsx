/** Briques partagées du module Comptabilité. */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search, X } from 'lucide-react';
import { api } from '@admin/lib/api';

let cache = null;
const listeners = new Set();
/** Référentiels (journaux, exercices, réglages, programmes) ; `reload` après un changement de paramètres. */
export function useComptaMeta() {
  const [meta, setMeta] = useState(cache);
  const reload = useCallback(() => api.get('/admin/erp/compta/meta').then(m => { cache = m; listeners.forEach(fn => fn(m)); }).catch(() => {}), []);
  useEffect(() => {
    listeners.add(setMeta);
    if (!cache) reload();
    return () => listeners.delete(setMeta);
  }, [reload]);
  return { meta, reload };
}

const nf = new Intl.NumberFormat('fr-FR');
/** Montant comptable : 1 250 000 (sans devise, colonnes alignées) ; vide pour 0. */
export const amt = (n, { zero = '' } = {}) => (!n ? zero : nf.format(n).replace(/ /g, ' '));
export const signed = n => (n < 0 ? `(${amt(-n)})` : amt(n, { zero: '0' }));

export const STATUS = { brouillon: { label: 'Brouillon', tone: 'warn' }, valide: { label: 'Validée', tone: 'ok' } };
export const SOURCES = {
  manuel: 'Saisie manuelle', versement: 'Versement client', appel_fonds: 'Appel de fonds VEFA', tma: 'Travaux modificatifs (TMA)', vente: 'Vente constatée',
  achat: 'Facture d’achat', caisse: 'Caisse', frais: 'Note de frais', parc: 'Parc auto', reglement: 'Règlement fournisseur', an: 'À-nouveaux', contrepassation: 'Contrepassation', paie: 'Paie', sage: 'Import Sage',
};
export const PAYMENT_STATUS = {
  a_payer: { label: 'À payer', tone: 'warn' }, en_retard: { label: 'En retard', tone: 'danger' }, partielle: { label: 'Partiellement payée', tone: 'warn' }, payee: { label: 'Payée', tone: 'ok' },
};

/** Saisie d'un compte : numéro avec suggestions du plan comptable ; `onMatch` reçoit le compte reconnu (ou null). */
export function AccountInput({ value, onChange, onMatch, placeholder = 'Compte', required, autoFocus, classes }) {
  const id = useId();
  const [options, setOptions] = useState([]);
  useEffect(() => {
    if (!value || value.length < 1) { setOptions([]); return undefined; }
    const t = setTimeout(() => api.get(`/admin/erp/compta/accounts?active=1&limit=200&q=${encodeURIComponent(value)}`)
      .then(rows => setOptions(rows.filter(a => !classes || classes.includes(a.class)).slice(0, 30))).catch(() => {}), 200);
    return () => clearTimeout(t);
  }, [value, classes]);
  const match = options.find(o => o.code === value);
  const matchKey = match ? `${match.code}:${match.partner_kind || ''}` : '';
  useEffect(() => { onMatch?.(match || null); }, [matchKey]);
  return (
    <>
      <input className="input tabular" list={id} value={value} onChange={e => onChange(e.target.value.trim())} placeholder={placeholder} required={required} autoFocus={autoFocus}
        title={match ? match.label : undefined} aria-label={placeholder} />
      <datalist id={id}>{options.map(o => <option key={o.code} value={o.code}>{o.label}</option>)}</datalist>
    </>
  );
}

export const PARTNER_KINDS = { client: 'Client', fournisseur: 'Fournisseur', employe: 'Salarié' };

const PARTNER_PLURAL = { client: 'clients', fournisseur: 'fournisseurs', employe: 'salariés' };

/**
 * Compte tiers d'une ligne d'écriture : code client, F00001 (fournisseur) ou matricule (salarié). Le champ ouvre un menu
 * avec sa barre de recherche (nom, code ou téléphone) ; `kind` restreint à la famille du compte de tiers (411 → clients…).
 * `value` : { partner_type, partner_id, code, name }. Le menu est rendu hors de la fenêtre de saisie pour ne pas être rogné
 * par le tableau des lignes, qui défile.
 */
export function PartnerInput({ value, kind, onChange, required }) {
  const id = useId();
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const searchRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [pos, setPos] = useState(null);
  const [active, setActive] = useState(0);
  const [result, setResult] = useState({ key: null, rows: [], error: false });
  const key = `${kind || ''}|${q.trim()}`;
  const loading = open && result.key !== key;
  const rows = loading ? [] : result.rows;

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    const t = setTimeout(() => api.get(`/admin/erp/compta/partners?${new URLSearchParams({ q: q.trim(), ...(kind ? { kind } : {}) })}`)
      .then(r => live && setResult({ key, rows: r, error: false }))
      .catch(() => live && setResult({ key, rows: [], error: true })), q ? 200 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [open, key]);
  useEffect(() => { setActive(0); }, [key]);

  // Position du menu sous le champ (au-dessus s'il manque de place), suivie au défilement et au redimensionnement
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const r = triggerRef.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.max(r.width, 340);
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      const below = window.innerHeight - r.bottom - 8;
      const up = below < 260 && r.top > below;
      setPos({ left, width, ...(up ? { bottom: window.innerHeight - r.top + 4, maxHeight: r.top - 12 } : { top: r.bottom + 4, maxHeight: below - 4 }) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    const outside = e => { if (!panelRef.current?.contains(e.target) && !triggerRef.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  useEffect(() => { panelRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const show = (initial = '') => { setQ(initial); setOpen(true); };
  const close = (refocus = true) => { setOpen(false); if (refocus) triggerRef.current?.focus(); };
  const select = p => { onChange({ partner_type: p.type, partner_id: p.id, code: p.code, name: p.name }); close(); };
  const triggerKey = e => {
    if (['ArrowDown', 'Enter', ' '].includes(e.key)) { e.preventDefault(); show(); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); show(e.key); } // saisie directe du code ou du nom
    else if ((e.key === 'Backspace' || e.key === 'Delete') && value?.partner_id) { e.preventDefault(); onChange(null); }
  };
  const searchKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.nativeEvent.stopPropagation(); close(); } // ferme le menu, pas la fenêtre de saisie
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (rows.length) setActive(i => (e.key === 'ArrowDown' ? Math.min(i + 1, rows.length - 1) : Math.max(i - 1, 0))); }
    else if (e.key === 'Enter') { e.preventDefault(); if (rows[active]) select(rows[active]); }
    else if (e.key === 'Tab') close(false);
  };

  const missing = required && !value?.partner_id;
  const label = kind ? PARTNER_KINDS[kind] : 'Tiers';
  return (
    <div className="partner-input">
      <button type="button" ref={triggerRef} className={`input partner-trigger${missing ? ' is-missing' : ''}`} onClick={() => (open ? close() : show())} onKeyDown={triggerKey}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? `${id}-panel` : undefined} aria-label={`Compte tiers${value?.code ? ` : ${value.code} ${value.name || ''}` : ''}`}
        title={value?.name || (kind ? `Compte de tiers : ${PARTNER_KINDS[kind].toLowerCase()} obligatoire` : 'Facultatif')}>
        <span className={value?.code ? 'tabular' : 'muted'}>{value?.code || label}</span>
        <ChevronDown aria-hidden="true" />
      </button>
      {value?.name && <div className="small muted partner-name" title={value.name}>{value.name}</div>}
      {open && pos && createPortal(
        <div ref={panelRef} id={`${id}-panel`} className="partner-pop" style={pos}
          onMouseUp={() => { if (!panelRef.current?.contains(document.activeElement)) searchRef.current?.focus(); }}>
          <div className="partner-pop-search">
            <Search aria-hidden="true" />
            <input ref={searchRef} autoFocus className="input" value={q} onChange={e => setQ(e.target.value)} onKeyDown={searchKey} autoComplete="off" role="combobox"
              aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list" aria-activedescendant={rows[active] ? `${id}-opt-${active}` : undefined}
              placeholder="Nom, code ou téléphone…" aria-label={`Rechercher ${kind ? `un ${label.toLowerCase()}` : 'un tiers'} par nom, code ou téléphone`} />
          </div>
          <ul id={`${id}-list`} role="listbox" aria-label={kind ? `Comptes ${PARTNER_PLURAL[kind]}` : 'Comptes tiers'} hidden={!rows.length}>
            {rows.map((o, i) => (
              <li key={`${o.type}:${o.id}`} id={`${id}-opt-${i}`} role="option" aria-selected={i === active}
                className={value?.partner_type === o.type && value?.partner_id === o.id ? 'is-current' : undefined}
                onMouseDown={e => e.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => select(o)}>
                <strong className="tabular">{o.code}</strong>
                <span className="small muted">{o.name}{kind ? '' : ` · ${PARTNER_KINDS[o.type]}`}{o.inactive ? ' (inactif)' : ''}</span>
              </li>
            ))}
          </ul>
          {!rows.length && <p className="small muted" role="status">{loading ? 'Recherche…' : result.error ? 'Recherche indisponible, réessayez.' : q.trim() ? 'Aucun tiers ne correspond à cette recherche.' : 'Aucun tiers enregistré.'}</p>}
          {Object.keys(PARTNER_KINDS).some(k => rows.filter(o => o.type === k).length >= 30) && (
            <p className="small muted partner-pop-hint">Seuls les 30 premiers {kind ? PARTNER_PLURAL[kind] : 'de chaque famille'} s'affichent : précisez la recherche.</p>
          )}
          {value?.partner_id && <button type="button" className="btn btn-sm btn-ghost partner-pop-clear" onMouseDown={e => e.preventDefault()} onClick={() => { onChange(null); close(); }}><X />Retirer le tiers</button>}
        </div>, document.body)}
    </div>
  );
}

/** Choix de la période des états : exercice entier ou dates. */
export function PeriodPicker({ meta, value, onChange }) {
  const years = meta?.fiscal_years || [];
  return (
    <div className="row" style={{ gap: 8 }}>
      <select className="select" style={{ width: 'auto' }} value={value.fiscal_year_id || ''} onChange={e => onChange({ ...value, fiscal_year_id: e.target.value, from: '', to: '' })} aria-label="Exercice">
        <option value="">Toutes périodes</option>
        {years.map(y => <option key={y.id} value={y.id}>Exercice {y.label}{y.status === 'cloture' ? ' (clôturé)' : ''}</option>)}
      </select>
      <input className="input" type="date" style={{ width: 'auto' }} value={value.from || ''} onChange={e => onChange({ ...value, from: e.target.value })} aria-label="Du" />
      <input className="input" type="date" style={{ width: 'auto' }} value={value.to || ''} onChange={e => onChange({ ...value, to: e.target.value })} aria-label="Au" />
      <label className="checkbox small"><input type="checkbox" checked={!!value.draft} onChange={e => onChange({ ...value, draft: e.target.checked })} />Brouillons compris</label>
    </div>
  );
}

export const periodQuery = p => new URLSearchParams(Object.entries({ fiscal_year_id: p.fiscal_year_id, from: p.from, to: p.to, draft: p.draft ? '1' : '' }).filter(([, v]) => v)).toString();

/** Téléchargement d'un tableau en CSV (séparateur « ; », lisible par Excel). */
export function downloadCsv(filename, header, rows) {
  const cell = v => { const s = v == null ? '' : String(v); return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = `﻿${[header, ...rows].map(r => r.map(cell).join(';')).join('\n')}\n`;
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
