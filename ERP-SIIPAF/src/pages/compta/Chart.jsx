import { useEffect, useState } from 'react';
import { Plus, Search, Pencil, Upload, BookCheck, FileSpreadsheet } from 'lucide-react';
import { api } from '@admin/lib/api';
import { useAuth, useResource, useToast, useSaved } from '@admin/lib/app-context';
import { Card, Skeleton, Empty, Modal, Field, ErrorBox, Badge } from '@admin/components/ui';
import SageImport from './SageImport';

const CLASSES = { 1: 'Ressources durables', 2: 'Actif immobilisé', 3: 'Stocks', 4: 'Tiers', 5: 'Trésorerie', 6: 'Charges', 7: 'Produits', 8: 'Hors activités ordinaires', 9: 'Analytique' };
const PARTNER = { client: 'Suivi par client', fournisseur: 'Suivi par fournisseur', employe: 'Suivi par salarié' };

/** Plan comptable SYSCOHADA révisé (comptes livrés et sous-comptes créés par le comptable). */
export default function Chart() {
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [cls, setCls] = useState('');
  const [edit, setEdit] = useState(null);
  const [importing, setImporting] = useState(null); // 'choix' | 'syscohada' | 'fichier'
  useEffect(() => { const t = setTimeout(() => setDebounced(q), 250); return () => clearTimeout(t); }, [q]);
  const list = useResource(`/admin/erp/compta/accounts?${new URLSearchParams(Object.entries({ q: debounced, class: cls }).filter(([, v]) => v))}`);
  const rows = list.data || [];

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row">
          <label className="search"><Search aria-hidden="true" /><input className="input" type="search" placeholder="Numéro ou intitulé" value={q} onChange={e => setQ(e.target.value)} aria-label="Rechercher un compte" /></label>
          <select className="select" style={{ width: 'auto' }} value={cls} onChange={e => setCls(e.target.value)} aria-label="Classe">
            <option value="">Toutes les classes</option>
            {Object.entries(CLASSES).map(([k, v]) => <option key={k} value={k}>Classe {k} — {v}</option>)}
          </select>
        </div>
        {can('compta:plan') && (
          <div className="row">
            <button className="btn" onClick={() => setImporting('choix')}><Upload />Importer</button>
            <button className="btn btn-primary" onClick={() => setEdit({})}><Plus />Sous-compte</button>
          </div>
        )}
      </div>
      <Card bodyClass="">
        {!list.data ? <div className="card-body"><Skeleton h={300} /></div> : !rows.length ? <div className="card-body"><Empty>Aucun compte.</Empty></div> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Numéro</th><th>Intitulé</th><th>Suivi</th><th /></tr></thead>
            <tbody>
              {rows.map(a => (
                <tr key={a.id} style={{ opacity: a.active ? 1 : 0.5 }}>
                  <td className="tabular" style={{ paddingLeft: 16 + Math.max(0, a.code.length - 2) * 10 }}><b>{a.code}</b></td>
                  <td className={a.code.length <= 2 ? '' : 'small'}>{a.code.length <= 2 ? <b>{a.label}</b> : a.label}{!a.system && <Badge> SIIPAF</Badge>}{!a.active && <Badge> Inactif</Badge>}</td>
                  <td className="small muted">{PARTNER[a.partner_kind] || ''}</td>
                  <td>{can('compta:plan') && <button className="btn btn-sm btn-ghost btn-icon" onClick={() => setEdit(a)} aria-label={`Modifier ${a.code}`}><Pencil /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Card>
      <p className="small muted">Plan livré : comptes principaux du SYSCOHADA révisé et sous-comptes utiles à un promoteur et aménageur (programmes en cours, logements et terrains achevés, ventes de logements et de terrains). « Importer » ajoute le plan SYSCOHADA révisé complet ou celui d’un fichier. À compléter et valider par le comptable.</p>
      {edit && <AccountForm account={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); list.reload(); }} />}
      {importing === 'choix' && <ImportChoice onClose={() => setImporting(null)} onPick={setImporting} />}
      {importing === 'syscohada' && <SyscohadaImport onClose={() => setImporting(null)} onDone={() => list.reload()} />}
      {importing === 'fichier' && <SageImport only={['plan']} title="Importer un plan comptable depuis un fichier" onClose={() => setImporting(null)} onDone={() => list.reload()} />}
    </div>
  );
}

function AccountForm({ account, onClose, onSaved }) {
  const toast = useToast();
  const saved = useSaved();
  const [f, setF] = useState({ code: account.code || '', label: account.label || '', active: account.active ?? true });
  const [error, setError] = useState(null);
  const save = async e => {
    e.preventDefault(); setError(null);
    try {
      if (account.id) await api.patch(`/admin/erp/compta/accounts/${account.id}`, { label: f.label, active: f.active });
      else await api.post('/admin/erp/compta/accounts', { code: f.code, label: f.label });
      saved('Compte enregistré'); onSaved();
    } catch (err) { setError(err); }
  };
  return (
    <Modal title={account.id ? `Compte ${account.code}` : 'Nouveau sous-compte'} onClose={onClose} footer={<><button className="btn btn-ghost" onClick={onClose}>Annuler</button><button className="btn btn-primary" form="acc-form">Enregistrer</button></>}>
      <form id="acc-form" className="stack" style={{ gap: 12 }} onSubmit={save}>
        <ErrorBox error={error} />
        <Field label="Numéro" hint="Il prolonge un compte existant : ex. 521200 pour une deuxième banque, 621300 pour un corps d’état"><input className="input tabular" required disabled={!!account.id} value={f.code} onChange={e => setF(x => ({ ...x, code: e.target.value.trim() }))} autoFocus={!account.id} /></Field>
        <Field label="Intitulé"><input className="input" required minLength={2} maxLength={160} value={f.label} onChange={e => setF(x => ({ ...x, label: e.target.value }))} /></Field>
        {account.id && <label className="checkbox"><input type="checkbox" checked={f.active} onChange={e => setF(x => ({ ...x, active: e.target.checked }))} />Compte utilisable en saisie</label>}
      </form>
    </Modal>
  );
}

/** Choix de l'import : plan SYSCOHADA révisé complet livré avec l'ERP, ou plan d'un fichier (Sage, Excel, CSV). */
function ImportChoice({ onClose, onPick }) {
  return (
    <Modal title="Importer un plan comptable" onClose={onClose} footer={<button className="btn btn-ghost" onClick={onClose}>Fermer</button>}>
      <div className="stack" style={{ gap: 12 }}>
        <button type="button" className="choice-card" onClick={() => onPick('syscohada')}>
          <BookCheck aria-hidden="true" />
          <span><b>Plan SYSCOHADA révisé complet</b><span className="small muted">Fourni par l’ERP : comptes et sous-comptes des classes 1 à 9. Ajoute ceux qui manquent, sans fichier.</span></span>
        </button>
        <button type="button" className="choice-card" onClick={() => onPick('fichier')}>
          <FileSpreadsheet aria-hidden="true" />
          <span><b>Depuis un fichier</b><span className="small muted">Plan exporté de Sage ou tenu dans Excel / CSV : vous indiquez la colonne du numéro et celle de l’intitulé, puis vous simulez avant d’importer.</span></span>
        </button>
        <p className="small muted">Dans les deux cas, seuls les comptes absents sont ajoutés : aucun compte existant n’est renommé ni supprimé.</p>
      </div>
    </Modal>
  );
}

const CLASS_ORDER = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** Plan SYSCOHADA révisé complet : aperçu des comptes absents par classe, puis ajout. */
function SyscohadaImport({ onClose, onDone }) {
  const saved = useSaved();
  const preview = useResource('/admin/erp/compta/accounts/syscohada');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [created, setCreated] = useState(null);
  const p = preview.data;
  const run = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api.post('/admin/erp/compta/accounts/syscohada');
      setCreated(r.created); saved(`${r.created} compte(s) ajouté(s) au plan`); onDone?.(); preview.reload();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <Modal title="Plan SYSCOHADA révisé complet" onClose={onClose} footer={<>
      <button className="btn btn-ghost" onClick={onClose}>{created != null ? 'Fermer' : 'Annuler'}</button>
      {created == null && <button className="btn btn-primary" disabled={!p?.missing || busy} onClick={run}><Upload />{p?.missing ? `Ajouter ${p.missing} compte(s)` : 'Ajouter'}</button>}
    </>}>
      <div className="stack" style={{ gap: 12 }}>
        <ErrorBox error={error || preview.error} />
        {!p ? <Skeleton h={160} /> : created != null ? (
          <p><b>{created}</b> compte(s) ajouté(s). Le plan compte désormais tous les comptes du SYSCOHADA révisé ; vos comptes et sous-comptes SIIPAF sont inchangés.</p>
        ) : !p.missing ? (
          <p>Le plan contient déjà les {p.total} comptes du SYSCOHADA révisé. Rien à ajouter.</p>
        ) : (
          <>
            <p className="small">Le plan SYSCOHADA révisé compte <b>{p.total}</b> comptes ; <b>{p.missing}</b> manquent dans votre plan. Ils seront ajoutés, actifs et utilisables en saisie ; les comptes existants gardent leur intitulé.</p>
            <div className="row small" style={{ gap: 6, flexWrap: 'wrap' }} aria-label="Comptes à ajouter par classe">
              {CLASS_ORDER.filter(c => p.by_class[c]).map(c => <Badge key={c}>Classe {c} : <b className="tabular">{p.by_class[c]}</b></Badge>)}
            </div>
            <div className="table-wrap" style={{ maxHeight: 260, overflow: 'auto' }}><table className="table table-compact">
              <caption className="small muted" style={{ textAlign: 'left', captionSide: 'top', paddingBottom: 6 }}>Comptes à ajouter{p.missing > p.preview.length ? ` (${p.preview.length} premiers sur ${p.missing})` : ''}</caption>
              <thead><tr><th>Numéro</th><th>Intitulé</th></tr></thead>
              <tbody>{p.preview.map(a => <tr key={a.code}><td className="tabular"><b>{a.code}</b></td><td className="small">{a.label}</td></tr>)}</tbody>
            </table></div>
          </>
        )}
      </div>
    </Modal>
  );
}
