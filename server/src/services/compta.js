/**
 * ERP · Comptabilité : écritures (brouillon → validée, numérotation chronologique, intangibilité, contrepassation),
 * écritures automatiques tirées des données du dashboard et de l'ERP (versements, appels de fonds, ventes, achats),
 * états (journal, grand livre, balance, bilan, compte de résultat, TVA, marge par programme) et export Sage.
 */
const { HttpError, isoDay, json } = require('../lib/http');
const { isLandType } = require('../lib/domain');
const {
  DEFAULT_SETTINGS, METHOD_JOURNAL, checkEntry, splitVat, BALANCE_SHEET, INCOME_STATEMENT, sageDate, accountClass, partnerKindOf,
} = require('../lib/compta');
const { SYSCOHADA_FULL_PLAN } = require('../lib/syscohadaPlan');

const insertedId = r => (typeof r === 'object' ? r.id : r);
const day = v => isoDay(v);

// ─── Réglages ───────────────────────────────────────────────
async function getSettings(db) {
  const row = await db('app_settings').where({ key: 'compta' }).first();
  const saved = json(row?.value, {}) || {};
  return {
    ...DEFAULT_SETTINGS, ...saved, accounts: { ...DEFAULT_SETTINGS.accounts, ...(saved.accounts || {}) }, sage: { ...DEFAULT_SETTINGS.sage, ...(saved.sage || {}) },
    depreciation_years: { ...DEFAULT_SETTINGS.depreciation_years, ...(saved.depreciation_years || {}) },
  };
}
async function saveSettings(db, patch) {
  const current = await getSettings(db);
  const next = {
    ...current, ...patch, accounts: { ...current.accounts, ...(patch.accounts || {}) }, sage: { ...current.sage, ...(patch.sage || {}) },
    depreciation_years: { ...current.depreciation_years, ...(patch.depreciation_years || {}) },
  };
  for (const code of Object.values(next.accounts)) {
    if (!(await db('acc_accounts').where({ code }).first())) throw new HttpError(400, `Compte ${code} absent du plan comptable.`);
  }
  const row = { key: 'compta', value: JSON.stringify(next), updated_at: new Date() };
  if (await db('app_settings').where({ key: 'compta' }).first()) await db('app_settings').where({ key: 'compta' }).update(row);
  else await db('app_settings').insert(row);
  return next;
}

// ─── Comptes, journaux, exercices ───────────────────────────
async function accountId(trx, code) {
  const a = await trx('acc_accounts').where({ code }).first('id', 'active');
  if (!a) throw new HttpError(400, `Compte ${code} absent du plan comptable.`);
  return a.id;
}

async function fiscalYearFor(trx, date) {
  return trx('acc_fiscal_years').where('start_date', '<=', date).where('end_date', '>=', date).orderBy('start_date', 'desc').first();
}

/** Une écriture ne peut être créée, modifiée ou validée que dans un exercice ouvert, après la date de verrouillage. */
function assertWritable(fy, date) {
  if (!fy) throw new HttpError(409, `Aucun exercice comptable ne couvre le ${date}. Créez-le dans « Paramètres ».`);
  if (fy.status === 'cloture') throw new HttpError(409, `L’exercice ${fy.label} est clôturé.`);
  if (fy.lock_date && date <= day(fy.lock_date)) throw new HttpError(409, `La période est verrouillée jusqu’au ${day(fy.lock_date)}.`);
}

// ─── Écritures ──────────────────────────────────────────────
/**
 * Crée une écriture (brouillon, ou validée si `validate`). `lines` : { account (code) | account_id, debit, credit,
 * partner_type, partner_id, label, project_id, lot_id, place_id }. `source_key` rend l'opération idempotente.
 * Axe analytique : programme ou lieu (siège, bureau, dépôt) ; une ligne sans programme reprend le lieu de l'écriture.
 */
async function createEntry(trx, { journal, date, label, ref = null, source = 'manuel', source_key = null, project_id = null, place_id = null, lines, userId = null, validate = false, reversal_of = null }) {
  const errors = checkEntry(lines);
  if (errors.length) throw new HttpError(400, errors.join(' '));
  const j = typeof journal === 'object' ? journal : await trx('acc_journals').where(Number.isInteger(journal) ? { id: journal } : { code: journal }).first();
  if (!j) throw new HttpError(400, 'Journal inconnu.');
  const fy = await fiscalYearFor(trx, date);
  assertWritable(fy, date);
  const [id] = await trx('acc_entries').insert({
    journal_id: j.id, fiscal_year_id: fy.id, date, label: String(label).slice(0, 255), ref, source, source_key, project_id, place_id: project_id ? null : place_id, reversal_of, created_by: userId,
  });
  const entryId = insertedId(id);
  let sort = 0;
  for (const l of lines) {
    await trx('acc_lines').insert({
      entry_id: entryId, account_id: l.account_id || await accountId(trx, l.account), partner_type: l.partner_type || null, partner_id: l.partner_id || null,
      label: (l.label || label || '').slice(0, 255), debit: Number(l.debit) || 0, credit: Number(l.credit) || 0,
      project_id: l.project_id ?? project_id ?? null, place_id: l.place_id !== undefined ? l.place_id : (l.project_id ?? project_id) ? null : place_id,
      lot_id: l.lot_id || null, sort: sort++,
    });
  }
  if (validate) await validateEntry(trx, entryId, userId);
  return trx('acc_entries').where({ id: entryId }).first();
}

/** Validation : numéro chronologique définitif (journal-exercice-n°), l'écriture devient intangible. */
async function validateEntry(trx, entryId, userId) {
  const e = await trx('acc_entries').where({ id: entryId }).first();
  if (!e) throw new HttpError(404, 'Écriture introuvable.');
  if (e.status === 'valide') return e;
  const fy = await trx('acc_fiscal_years').where({ id: e.fiscal_year_id }).first();
  assertWritable(fy, day(e.date));
  const lines = await trx('acc_lines').where({ entry_id: e.id });
  const errors = checkEntry(lines.map(l => ({ debit: Number(l.debit), credit: Number(l.credit) })));
  if (errors.length) throw new HttpError(400, errors.join(' '));
  const j = await trx('acc_journals').where({ id: e.journal_id }).first();
  const prefix = `${j.code}-${fy.label}-`;
  const last = await trx('acc_entries').where('number', 'like', `${prefix}%`).orderBy('number', 'desc').first('number');
  const n = last ? Number(last.number.slice(prefix.length)) + 1 : 1;
  await trx('acc_entries').where({ id: e.id }).update({ status: 'valide', number: `${prefix}${String(n).padStart(5, '0')}`, validated_by: userId, validated_at: new Date(), updated_at: new Date() });
  return trx('acc_entries').where({ id: e.id }).first();
}

/** Remplace les lignes d'un brouillon. Une écriture validée ne se modifie pas : on la contrepasse. */
async function updateDraft(trx, entryId, data) {
  const e = await trx('acc_entries').where({ id: entryId }).first();
  if (!e) throw new HttpError(404, 'Écriture introuvable.');
  if (e.status === 'valide') throw new HttpError(409, 'Écriture validée : elle ne peut plus être modifiée. Contrepassez-la.');
  const date = data.date || day(e.date);
  const fy = await fiscalYearFor(trx, date);
  assertWritable(fy, date);
  if (data.lines) {
    const errors = checkEntry(data.lines);
    if (errors.length) throw new HttpError(400, errors.join(' '));
    await trx('acc_lines').where({ entry_id: e.id }).del();
    let sort = 0;
    for (const l of data.lines) {
      await trx('acc_lines').insert({
        entry_id: e.id, account_id: l.account_id || await accountId(trx, l.account), partner_type: l.partner_type || null, partner_id: l.partner_id || null,
        label: (l.label || data.label || e.label).slice(0, 255), debit: Number(l.debit) || 0, credit: Number(l.credit) || 0,
        project_id: l.project_id ?? null, place_id: l.project_id ? null : l.place_id ?? null, lot_id: l.lot_id || null, sort: sort++,
      });
    }
  }
  const patch = { updated_at: new Date(), fiscal_year_id: fy.id };
  for (const k of ['date', 'label', 'ref', 'project_id', 'place_id']) if (data[k] !== undefined) patch[k] = data[k];
  if (data.journal_id) patch.journal_id = data.journal_id;
  await trx('acc_entries').where({ id: e.id }).update(patch);
  return trx('acc_entries').where({ id: e.id }).first();
}

async function deleteDraft(trx, entryId) {
  const e = await trx('acc_entries').where({ id: entryId }).first();
  if (!e) throw new HttpError(404, 'Écriture introuvable.');
  if (e.status === 'valide') throw new HttpError(409, 'Une écriture validée ne se supprime pas : contrepassez-la.');
  // Contrepassation d'un versement supprimé, créée par « Synchroniser » : supprimée, elle serait recréée à la synchronisation
  // suivante (l'écriture validée du versement resterait sans annulation). Elle se valide.
  if (e.source_key && e.source_key.startsWith('reverse:payment:')) {
    throw new HttpError(409, 'Cette contrepassation annule l’écriture d’un versement supprimé : validez-la. Supprimée, l’écriture du versement resterait comptée.');
  }
  await trx('acc_entries').where({ id: e.id }).del();
}

/** Contrepassation : écriture inverse (débit ↔ crédit) liée à l'origine, à la date choisie. */
async function reverseEntry(trx, entryId, { date, userId, validate = false, reason = null }) {
  const e = await trx('acc_entries').where({ id: entryId }).first();
  if (!e) throw new HttpError(404, 'Écriture introuvable.');
  if (e.status !== 'valide') throw new HttpError(409, 'Seule une écriture validée se contrepasse ; un brouillon se modifie ou se supprime.');
  if (await trx('acc_entries').where({ reversal_of: e.id }).first()) throw new HttpError(409, 'Cette écriture a déjà été contrepassée.');
  const lines = await trx('acc_lines').where({ entry_id: e.id }).orderBy('sort');
  return createEntry(trx, {
    journal: e.journal_id, date: date || day(new Date()), label: `Contrepassation ${e.number}${reason ? ` (${reason})` : ''} — ${e.label}`.slice(0, 255), ref: e.number,
    source: 'contrepassation', source_key: e.source_key ? `reverse:${e.source_key}` : null, project_id: e.project_id, reversal_of: e.id, userId, validate,
    lines: lines.map(l => ({ account_id: l.account_id, partner_type: l.partner_type, partner_id: l.partner_id, label: l.label, debit: Number(l.credit), credit: Number(l.debit), project_id: l.project_id, lot_id: l.lot_id })),
  });
}

/** Écriture avec ses lignes (comptes, tiers, programmes). */
async function entryDetail(db, entryId) {
  const e = await db('acc_entries as e').join('acc_journals as j', 'j.id', 'e.journal_id').leftJoin('users as u', 'u.id', 'e.validated_by')
    .where('e.id', entryId).first('e.*', 'j.code as journal_code', 'j.label as journal_label', 'u.name as validated_by_name');
  if (!e) throw new HttpError(404, 'Écriture introuvable.');
  const lines = await db('acc_lines as l').join('acc_accounts as a', 'a.id', 'l.account_id').leftJoin('projects as p', 'p.id', 'l.project_id')
    .where('l.entry_id', e.id).orderBy('l.sort').select('l.*', 'a.code as account_code', 'a.label as account_label', 'a.partner_kind as account_partner_kind', 'p.name as project_name');
  const [names, codes] = await Promise.all([partnerNames(db, lines), partnerCodes(db, lines)]);
  const reversed = await db('acc_entries').where({ reversal_of: e.id }).first('id', 'number', 'status', 'date');
  const reverses = e.reversal_of ? await db('acc_entries').where({ id: e.reversal_of }).first('id', 'number', 'status') : null;
  return {
    ...e, date: day(e.date), reversed_by: reversed ? { ...reversed, date: day(reversed.date) } : null, reverses: reverses || null,
    lines: lines.map(l => ({
      ...l, debit: Number(l.debit), credit: Number(l.credit),
      partner_name: names[`${l.partner_type}:${l.partner_id}`] || null, partner_code: codes[`${l.partner_type}:${l.partner_id}`] || null,
    })),
  };
}

/** Code de chaque tiers des lignes (code client, F00001, matricule), comme dans la colonne « Compte tiers ». */
async function partnerCodes(db, lines) {
  const ids = kind => [...new Set(lines.filter(l => l.partner_type === kind && l.partner_id).map(l => l.partner_id))];
  const [clients, employees] = await Promise.all([
    ids('client').length ? db('leads').whereIn('id', ids('client')).select('id', 'client_code') : [],
    ids('employe').length ? db('employees').whereIn('id', ids('employe')).select('id', 'matricule') : [],
  ]);
  return {
    ...Object.fromEntries(clients.map(c => [`client:${c.id}`, c.client_code || `C${c.id}`])),
    ...Object.fromEntries(ids('fournisseur').map(id => [`fournisseur:${id}`, `F${String(id).padStart(5, '0')}`])),
    ...Object.fromEntries(employees.map(x => [`employe:${x.id}`, x.matricule])),
  };
}

async function partnerNames(db, lines) {
  const ids = kind => [...new Set(lines.filter(l => l.partner_type === kind && l.partner_id).map(l => l.partner_id))];
  const [clients, suppliers, employees] = await Promise.all([
    ids('client').length ? db('leads').whereIn('id', ids('client')).select('id', 'name', 'client_code') : [],
    ids('fournisseur').length ? db('suppliers').whereIn('id', ids('fournisseur')).select('id', 'name') : [],
    ids('employe').length ? db('employees').whereIn('id', ids('employe')).select('id', 'first_name', 'last_name', 'matricule') : [],
  ]);
  return {
    ...Object.fromEntries(clients.map(c => [`client:${c.id}`, `${c.name}${c.client_code ? ` (${c.client_code})` : ''}`])),
    ...Object.fromEntries(suppliers.map(s => [`fournisseur:${s.id}`, s.name])),
    ...Object.fromEntries(employees.map(e => [`employe:${e.id}`, `${e.last_name} ${e.first_name} (${e.matricule})`])),
  };
}

// ─── Comptes de tiers (colonne « Compte tiers » de la saisie) ─────────────────
// Code du tiers, le même que dans l'export Sage : code client, F00001 pour un fournisseur, matricule pour un salarié
const supplierCode = id => `F${String(id).padStart(5, '0')}`;
const PARTNER_KIND_LABEL = { client: 'client', fournisseur: 'fournisseur', employe: 'salarié' };

/** Recherche de tiers par code ou nom ; `kind` restreint à une famille (compte 411 → clients, 401 → fournisseurs, 42 → salariés). */
async function searchPartners(db, { q = '', kind = null, limit = 30 } = {}) {
  const like = `%${q}%`;
  const out = [];
  if (!kind || kind === 'client') {
    const s = q.match(/^C(\d+)$/i);
    const rows = await db('leads').where(b => b.whereNotNull('client_code').orWhereExists(db('sales').whereRaw('sales.lead_id = leads.id')))
      .modify(x => q && x.where(b => b.where('name', 'like', like).orWhere('client_code', 'like', like).orWhere('phone', 'like', like).modify(y => s && y.orWhere('id', Number(s[1])))))
      .orderBy('name').limit(limit).select('id', 'name', 'client_code');
    out.push(...rows.map(c => ({ type: 'client', id: c.id, code: c.client_code || `C${c.id}`, name: c.name })));
  }
  if (!kind || kind === 'fournisseur') {
    const f = q.match(/^F0*(\d+)$/i);
    const rows = await db('suppliers').modify(x => q && x.where(b => b.where('name', 'like', like).modify(y => f && y.orWhere('id', Number(f[1])))))
      .orderBy([{ column: 'active', order: 'desc' }, { column: 'name' }]).limit(limit).select('id', 'name', 'active');
    out.push(...rows.map(x => ({ type: 'fournisseur', id: x.id, code: supplierCode(x.id), name: x.name, inactive: !x.active })));
  }
  if ((!kind || kind === 'employe') && await db.schema.hasTable('employees')) {
    const rows = await db('employees').modify(x => q && x.where(b => b.where('last_name', 'like', like).orWhere('first_name', 'like', like).orWhere('matricule', 'like', like)))
      .orderBy(['last_name', 'first_name']).limit(limit).select('id', 'last_name', 'first_name', 'matricule', 'end_date');
    out.push(...rows.map(x => ({ type: 'employe', id: x.id, code: x.matricule, name: `${x.last_name} ${x.first_name}`, inactive: !!x.end_date })));
  }
  return out; // `limit` par famille : sans filtre, les clients ne masquent plus les fournisseurs et salariés
}

/**
 * Saisie manuelle : sur un compte de tiers (clients 411…, fournisseurs 401…, salariés 421/422…), le tiers est obligatoire
 * et doit être de la bonne famille, comme le compte collectif de Sage ; il doit exister. Ailleurs, un tiers reste permis
 * (les écritures automatiques d'une vente portent le client sur toutes leurs lignes).
 */
async function assertLinePartners(db, lines) {
  const codes = [...new Set(lines.map(l => l.account).filter(Boolean))];
  const accounts = Object.fromEntries((await db('acc_accounts').whereIn('code', codes).select('code', 'partner_kind')).map(a => [a.code, a.partner_kind]));
  const tables = { client: 'leads', fournisseur: 'suppliers', employe: 'employees' };
  const errors = [];
  for (const [i, l] of lines.entries()) {
    const kind = accounts[l.account];
    if (kind && (!l.partner_id || l.partner_type !== kind)) {
      errors.push(`Ligne ${i + 1} : le compte ${l.account} est un compte de tiers ${PARTNER_KIND_LABEL[kind]}s, indiquez le ${PARTNER_KIND_LABEL[kind]} dans la colonne « Compte tiers ».`);
    } else if (l.partner_id && l.partner_type && !(await db(tables[l.partner_type]).where({ id: l.partner_id }).first('id'))) {
      errors.push(`Ligne ${i + 1} : tiers introuvable.`);
    }
  }
  if (errors.length) throw new HttpError(400, errors.join(' '));
}

// ─── Plan SYSCOHADA révisé complet (livré avec l'ERP) ─────────────────────────
/** Comptes du plan complet absents du plan de l'ERP, dans l'ordre du plan. */
async function syscohadaMissing(db) {
  const have = new Set(await db('acc_accounts').pluck('code'));
  return SYSCOHADA_FULL_PLAN.filter(([code]) => !have.has(code));
}
/** Ajoute les comptes absents (livrés, actifs) ; les comptes existants gardent leur intitulé et leur état. */
async function importSyscohadaPlan(trx) {
  const missing = await syscohadaMissing(trx);
  const rows = missing.map(([code, label]) => ({ code, label, class: accountClass(code), partner_kind: partnerKindOf(code), active: true, system: true }));
  for (let i = 0; i < rows.length; i += 100) await trx('acc_accounts').insert(rows.slice(i, i + 100));
  return rows.length;
}

// ─── Écritures automatiques (données du dashboard et de l'ERP) ─────────────────
const saleLabel = s => `${s.client_name} — ${s.project_name}, lot ${s.lot_code}`;
const saleAccount = (settings, s) => (isLandType(s.property_type) || s.project_category === 'lotissement' ? settings.accounts.sale_land : settings.accounts.sale_housing);

/** Lignes « vente constatée » : client (ou avances) au débit, produit HT et TVA au crédit. */
function revenueLines(settings, s, ttc, debits) {
  const { ht, vat } = splitVat(ttc, settings.vat_sales_rate);
  const common = { partner_type: 'client', partner_id: s.lead_id, project_id: s.project_id, lot_id: s.lot_id };
  const lines = debits.filter(d => d.amount > 0).map(d => ({ account: d.account, debit: d.amount, ...common }));
  lines.push({ account: saleAccount(settings, s), credit: ht, project_id: s.project_id, lot_id: s.lot_id });
  if (vat) lines.push({ account: settings.accounts.vat_collected, credit: vat, project_id: s.project_id, lot_id: s.lot_id });
  return lines;
}

/**
 * Synchronise la comptabilité avec les opérations commerciales : une écriture par versement, par appel de fonds
 * émis (VEFA à l'avancement) et par vente constatée (acte ou livraison). Les opérations hors exercice ouvert sont
 * ignorées (comptées), un versement supprimé fait disparaître son brouillon ou contrepasse son écriture validée.
 * Dossiers de vente séparés de la comptabilité (`sales_linked` faux) : rien n'est créé ni modifié.
 */
async function syncAutoEntries(db, userId = null) {
  const settings = await getSettings(db);
  const stats = { created: 0, skipped: 0, reversed: 0, removed: 0, errors: [] };
  if (!settings.sales_linked) return { ...stats, separated: true };
  const years = await db('acc_fiscal_years').where({ status: 'ouvert' });
  if (!years.length) return { ...stats, no_fiscal_year: true };
  const inOpenYear = date => years.some(y => date >= day(y.start_date) && date <= day(y.end_date) && !(y.lock_date && date <= day(y.lock_date)));
  const has = new Set((await db('acc_entries').whereNotNull('source_key').pluck('source_key')));
  const sales = await db('sales as s').join('lots as l', 'l.id', 's.lot_id').join('projects as p', 'p.id', 'l.project_id').join('leads as ld', 'ld.id', 's.lead_id').leftJoin('ref_items as pt', 'pt.id', 'l.property_type_id')
    .select('s.*', 'l.code as lot_code', 'pt.label as property_type', 'l.project_id', 'p.name as project_name', 'p.category as project_category', 'ld.name as client_name');
  const saleBy = Object.fromEntries(sales.map(s => [s.id, s]));
  const validate = !!settings.auto_validate;
  const make = async (key, entry) => {
    if (has.has(key)) return;
    if (!inOpenYear(entry.date)) { stats.skipped++; return; }
    try {
      await db.transaction(trx => createEntry(trx, { ...entry, source_key: key, userId, validate }));
      has.add(key); stats.created++;
    } catch (e) { stats.errors.push(`${key} : ${e.message}`); }
  };

  // 1. Ventes constatées : acte définitif (échéancier) ou livraison (VEFA en mode « livraison »)
  const recognized = {};
  for (const s of sales) {
    if (s.status === 'desiste') continue;
    const mode = s.vefa ? settings.revenue_vefa : settings.revenue_echeancier;
    const at = s.vefa ? (mode === 'livraison' ? day(s.delivered_at) : null) : (mode === 'acte' ? day(s.signed_at) : null);
    if (!at) continue;
    recognized[s.id] = at;
    const paidBefore = (await db('payments').where({ sale_id: s.id }).select('amount_fcfa', 'paid_at'))
      .filter(p => day(p.paid_at) <= at).reduce((t, p) => t + Number(p.amount_fcfa), 0);
    const price = Number(s.price_fcfa);
    const advance = Math.min(paidBefore, price);
    await make(`sale_revenue:${s.id}`, {
      journal: 'VT', date: at, label: `Vente constatée — ${saleLabel(s)}`, ref: s.client_code || null, source: 'vente', project_id: s.project_id,
      lines: revenueLines(settings, s, price, [{ account: settings.accounts.client_advance, amount: advance }, { account: settings.accounts.client, amount: price - advance }]),
    });
  }

  // 2. Appels de fonds émis (VEFA à l'avancement) : facture client
  if (settings.revenue_vefa === 'avancement') {
    const calls = await db('fund_calls').where({ status: 'appele' }).select('*');
    for (const c of calls) {
      const s = saleBy[c.sale_id];
      if (!s || s.status === 'desiste') continue;
      await make(`fund_call:${c.id}`, {
        journal: 'VT', date: day(c.called_at), label: `Appel de fonds « ${c.label} » (${Number(c.pct)} %) — ${saleLabel(s)}`, ref: s.client_code || null, source: 'appel_fonds', project_id: s.project_id,
        lines: revenueLines(settings, s, Number(c.amount_fcfa), [{ account: settings.accounts.client, amount: Number(c.amount_fcfa) }]),
      });
    }
  }

  // 2 bis. Travaux modificatifs (TMA) acceptés par l'acquéreur : facture client à la date de l'accord (sauf vente
  // constatée à l'encaissement : le versement porte alors le produit)
  for (const t of await db('worksite_changes').whereIn('status', ['acceptee', 'realisee']).whereNotNull('answered_at').select('*')) {
    const s = saleBy[t.sale_id];
    if (!s || s.status === 'desiste' || (!s.vefa && settings.revenue_echeancier === 'encaissement')) continue;
    await make(`tma:${t.id}`, {
      journal: 'VT', date: day(t.answered_at), label: `Travaux modificatifs ${t.reference} — ${saleLabel(s)}`, ref: s.client_code || null, source: 'tma', project_id: s.project_id,
      lines: revenueLines(settings, s, Number(t.amount_fcfa), [{ account: settings.accounts.client, amount: Number(t.amount_fcfa) }]),
    });
  }

  // 3. Versements des clients (saisis par le comptable dans le dashboard ou l'ERP)
  const journals = Object.fromEntries((await db('acc_journals as j').leftJoin('acc_accounts as a', 'a.id', 'j.account_id').select('j.*', 'a.code as account_code')).map(j => [j.code, j]));
  const payments = await db('payments').select('*');
  for (const p of payments) {
    const s = saleBy[p.sale_id];
    if (!s) continue;
    const date = day(p.paid_at);
    const j = journals[METHOD_JOURNAL[p.method] || 'BQ'];
    if (!j?.account_code) { stats.errors.push(`payment:${p.id} : le journal ${METHOD_JOURNAL[p.method]} n’a pas de compte de trésorerie.`); continue; }
    const amount = Number(p.amount_fcfa);
    const common = { partner_type: 'client', partner_id: s.lead_id, project_id: s.project_id, lot_id: s.lot_id };
    let lines;
    if (!s.vefa && settings.revenue_echeancier === 'encaissement') {
      // La vente est constatée au fil des encaissements : trésorerie / produit HT et TVA
      lines = [{ account: j.account_code, debit: amount, project_id: s.project_id }, ...revenueLines(settings, s, amount, [])];
    } else {
      const invoiced = s.vefa ? settings.revenue_vefa === 'avancement' || (recognized[s.id] && date >= recognized[s.id]) : recognized[s.id] && date >= recognized[s.id];
      lines = [{ account: j.account_code, debit: amount, project_id: s.project_id }, { account: invoiced ? settings.accounts.client : settings.accounts.client_advance, credit: amount, ...common }];
    }
    await make(`payment:${p.id}`, {
      journal: j, date, label: `Versement ${p.method === 'mobile_money' ? 'Mobile Money' : p.method} — ${saleLabel(s)}`, ref: p.reference || null, source: 'versement', project_id: s.project_id, lines,
    });
  }

  // 4. Versement supprimé dans le dashboard : brouillon effacé, écriture validée contrepassée
  const paymentIds = new Set(payments.map(p => `payment:${p.id}`));
  const orphans = await db('acc_entries').where({ source: 'versement' }).whereNotNull('source_key');
  for (const e of orphans) {
    if (paymentIds.has(e.source_key)) continue;
    if (e.status !== 'valide') { await db('acc_entries').where({ id: e.id }).del(); stats.removed++; continue; }
    if (has.has(`reverse:${e.source_key}`)) continue;
    try { await db.transaction(trx => reverseEntry(trx, e.id, { date: day(new Date()), userId })); stats.reversed++; } catch (err) { stats.errors.push(`${e.source_key} : ${err.message}`); }
  }
  return stats;
}

/**
 * Opérations commerciales qui attendent leur écriture (versements, appels de fonds émis, travaux modificatifs acceptés) dans un
 * exercice ouvert : ce que « Synchroniser » créerait. Les ventes constatées ne sont pas comptées (calcul propre au mode choisi).
 * Toujours 0 quand les dossiers de vente sont séparés de la comptabilité.
 */
async function pendingSync(db) {
  const settings = await getSettings(db);
  if (!settings.sales_linked) return 0;
  const years = await db('acc_fiscal_years').where({ status: 'ouvert' });
  if (!years.length) return 0;
  const open = date => years.some(y => date >= day(y.start_date) && date <= day(y.end_date) && !(y.lock_date && date <= day(y.lock_date)));
  const has = new Set(await db('acc_entries').whereNotNull('source_key').pluck('source_key'));
  const [payments, calls, tmas] = await Promise.all([
    db('payments').select('id', 'paid_at'),
    settings.revenue_vefa === 'avancement' ? db('fund_calls').where({ status: 'appele' }).select('id', 'called_at') : [],
    db('worksite_changes').whereIn('status', ['acceptee', 'realisee']).whereNotNull('answered_at').select('id', 'answered_at'),
  ]);
  return payments.filter(p => !has.has(`payment:${p.id}`) && open(day(p.paid_at))).length
    + calls.filter(c => !has.has(`fund_call:${c.id}`) && open(day(c.called_at))).length
    + tmas.filter(t => !has.has(`tma:${t.id}`) && open(day(t.answered_at))).length;
}

/**
 * Seuil d'alerte de trésorerie (Comptabilité › Paramètres, 0 = désactivé) : { threshold, total, under }. Le total est celui de la
 * Vue Direction (banque, caisse et Mobile Money, brouillons compris) ; sans exercice ouvert (comptabilité pas encore commencée),
 * l'alerte ne se déclenche pas. `total` peut être fourni quand il est déjà calculé.
 */
async function treasuryStatus(db, { total = null, fiscalYear = undefined, now = new Date() } = {}) {
  const threshold = await require('./moduleSettings').value(db, 'compta_treasury_threshold_fcfa');
  const fy = fiscalYear !== undefined ? fiscalYear : await fiscalYearFor(db, isoDay(now));
  const sum = total != null ? total : (await treasury(db, { includeDraft: true })).reduce((t, j) => t + j.balance, 0);
  return { threshold, total: sum, under: threshold > 0 && !!fy && sum < threshold };
}

/**
 * Alerte `tresorerie.seuil` : une seule fois par passage sous le seuil. L'état est gardé dans app_settings
 * (« treasury_alert_state » : sous / ok) ; il est réarmé quand la trésorerie repasse au-dessus du seuil (ou que l'alerte est
 * désactivée) et l'alerte précédente est alors marquée lue.
 */
async function treasuryTick(db, now = new Date()) {
  const key = 'treasury_alert_state';
  const s = await treasuryStatus(db, { now });
  const row = await db('app_settings').where({ key }).first();
  const wasUnder = row?.value === 'sous';
  const save = async value => {
    if (row) await db('app_settings').where({ key }).update({ value, updated_at: new Date() });
    else await db('app_settings').insert({ key, value });
  };
  const notifications = require('./notifications');
  if (!s.under) {
    if (wasUnder) { await save('ok'); await notifications.resolve(db, 'tresorerie:seuil:'); }
    return 0;
  }
  if (wasUnder) return 0;
  await save('sous');
  const money = n => `${Number(n || 0).toLocaleString('fr-FR').replace(/[  ]/g, ' ')} FCFA`;
  return notifications.inform(db, 'tresorerie.seuil', {
    key: `tresorerie:seuil:${now.toISOString()}`, link: '/compta/etats',
    title: `Trésorerie sous le seuil d’alerte : ${money(s.total)}`,
    body: `Seuil réglé à ${money(s.threshold)} (Comptabilité › Paramètres) : banque, caisse et Mobile Money. Prochaine alerte quand elle repassera au-dessus puis sous le seuil.`,
  });
}

/** Tâche horaire : « N opérations à synchroniser » dans la cloche de la Comptabilité, une fois par jour tant qu'il en reste ; seuil de trésorerie ; caisse (journées à arrêter, plafond). */
async function tick(db, now = new Date()) {
  await treasuryTick(db, now).catch(e => console.error('[compta] seuil de trésorerie :', e.message));
  await require('./caisse').tick(db, now).catch(e => console.error('[caisse]', e.message));
  const n = await pendingSync(db);
  // Plus rien à synchroniser (ou dossiers de vente séparés) : les alertes déjà envoyées sont marquées lues
  if (!n) { await require('./notifications').resolve(db, 'compta:sync:'); return 0; }
  return require('./notifications').inform(db, 'compta.a_synchroniser', {
    key: `compta:sync:${isoDay(now)}`, title: `${n} opération(s) à synchroniser en Comptabilité`,
    body: 'Versements, appels de fonds ou travaux modificatifs sans écriture : bouton « Synchroniser » dans Écritures.', link: '/compta/ecritures',
  });
}

// ─── Achats ─────────────────────────────────────────────────
async function nextPurchaseNumber(trx, date) {
  const prefix = `ACH-${date.slice(0, 4)}-`;
  const last = await trx('purchase_invoices').where('number', 'like', `${prefix}%`).orderBy('number', 'desc').first('number');
  return `${prefix}${String(last ? Number(last.number.slice(prefix.length)) + 1 : 1).padStart(4, '0')}`;
}

/** Validation d'une facture d'achat : écriture AC (charge HT par programme + TVA récupérable / fournisseur TTC). */
async function validatePurchase(db, invoiceId, userId) {
  const settings = await getSettings(db);
  return db.transaction(async trx => {
    const inv = await trx('purchase_invoices as i').join('suppliers as s', 's.id', 'i.supplier_id').where('i.id', invoiceId).first('i.*', 's.name as supplier_name');
    if (!inv) throw new HttpError(404, 'Facture introuvable.');
    if (inv.status !== 'brouillon') throw new HttpError(409, 'Facture déjà validée.');
    const date = day(inv.date);
    const lines = [{ account_id: inv.expense_account_id, debit: Number(inv.amount_ht), project_id: inv.project_id, place_id: inv.place_id }];
    if (Number(inv.vat_amount)) lines.push({ account: settings.accounts.vat_deductible, debit: Number(inv.vat_amount), project_id: inv.project_id, place_id: inv.place_id });
    lines.push({ account: settings.accounts.supplier, credit: Number(inv.amount_ttc), partner_type: 'fournisseur', partner_id: inv.supplier_id, project_id: inv.project_id, place_id: inv.place_id });
    await createEntry(trx, {
      journal: 'AC', date, label: `${inv.supplier_name} — ${inv.label}`, ref: inv.supplier_ref || inv.number, source: 'achat', source_key: `purchase:${inv.id}`,
      project_id: inv.project_id, place_id: inv.place_id, lines, userId, validate: !!settings.auto_validate,
    });
    await trx('purchase_invoices').where({ id: inv.id }).update({ status: 'validee', updated_at: new Date() });
    // Facture issue des réceptions d'une commande : ses acomptes sont imputés (seul le solde reste dû)
    await applyOrderAdvances(trx, inv, settings, userId);
    return trx('purchase_invoices').where({ id: inv.id }).first();
  });
}

/**
 * Acomptes versés sur la commande d'origine d'une facture (Achats & stocks) : imputés à la validation de la facture,
 * dans l'ordre des versements, jusqu'au montant TTC (écriture OD : fournisseur / avances fournisseurs). Chaque
 * imputation est un règlement de la facture (purchase_payments.advance_id), sans mouvement de trésorerie.
 */
async function applyOrderAdvances(trx, inv, settings, userId) {
  const order = await trx('appro_invoice_receipts as i').join('appro_movements as m', 'm.id', 'i.movement_id').where('i.invoice_id', inv.id).first('m.order_id');
  if (!order?.order_id) return;
  const advances = (await trx('appro_order_advances').where({ order_id: order.order_id }).orderBy('id')).filter(a => Number(a.amount) > Number(a.applied_amount));
  if (!advances.length) return;
  const od = await trx('acc_journals').where({ code: 'OD' }).first();
  if (!od) throw new HttpError(400, 'Journal OD introuvable : il sert à imputer les acomptes fournisseurs.');
  const [{ paid }] = await trx('purchase_payments').where({ invoice_id: inv.id }).sum({ paid: 'amount' });
  let rest = Number(inv.amount_ttc) - (Number(paid) || 0);
  const date = day(inv.date);
  for (const a of advances) {
    if (rest <= 0) break;
    const amount = Math.min(rest, Number(a.amount) - Number(a.applied_amount));
    const [pid] = await trx('purchase_payments').insert({ invoice_id: inv.id, date, amount, journal_id: od.id, reference: a.reference ? `Acompte ${a.reference}` : 'Acompte sur commande', advance_id: a.id, created_by: userId });
    await createEntry(trx, {
      journal: 'OD', date, label: `Imputation de l’acompte — ${inv.supplier_name} — ${inv.label}`, ref: inv.number, source: 'reglement', source_key: `purchase_advance_use:${insertedId(pid)}`,
      project_id: inv.project_id, place_id: inv.place_id, userId, validate: !!settings.auto_validate,
      lines: [
        { account: settings.accounts.supplier, debit: amount, partner_type: 'fournisseur', partner_id: inv.supplier_id, project_id: inv.project_id, place_id: inv.place_id },
        { account: settings.accounts.supplier_advance, credit: amount, partner_type: 'fournisseur', partner_id: inv.supplier_id, project_id: inv.project_id, place_id: inv.place_id },
      ],
    });
    await trx('appro_order_advances').where({ id: a.id }).increment('applied_amount', amount);
    rest -= amount;
  }
}

/** Acompte versé au fournisseur sur un bon de commande confirmé, avant réception et facture (avance fournisseurs / trésorerie). */
async function payOrderAdvance(db, orderId, { date, amount, journal_id, reference }, userId) {
  const settings = await getSettings(db);
  return db.transaction(async trx => {
    const o = await trx('appro_orders as o').join('suppliers as s', 's.id', 'o.supplier_id').where('o.id', orderId).first('o.*', 's.name as supplier_name');
    if (!o) throw new HttpError(404, 'Commande introuvable.');
    if (!['confirmee', 'partielle'].includes(o.status)) throw new HttpError(409, 'Un acompte se verse sur une commande confirmée, avant sa réception complète.');
    const [{ s }] = await trx('appro_order_advances').where({ order_id: o.id }).sum({ s: 'amount' });
    const left = Number(o.amount_ttc) - (Number(s) || 0);
    if (amount > left) throw new HttpError(400, `L’acompte dépasse le montant restant de la commande (${left.toLocaleString('fr-FR')} FCFA TTC).`);
    const j = await trx('acc_journals as j').join('acc_accounts as a', 'a.id', 'j.account_id').where('j.id', journal_id).first('j.*', 'a.code as account_code');
    if (!j || !['banque', 'caisse', 'mobile'].includes(j.kind)) throw new HttpError(400, 'Choisissez un journal de trésorerie (banque, caisse, Mobile Money).');
    const loc = await trx('appro_locations').where({ id: o.location_id }).first();
    const site = await require('./lieux').resolvePlace(trx, { worksite_id: loc?.worksite_id, place_id: loc?.place_id });
    const [aid] = await trx('appro_order_advances').insert({ order_id: o.id, date, amount, journal_id, reference: reference || null, created_by: userId });
    await createEntry(trx, {
      journal: j, date, label: `Acompte ${o.supplier_name} — ${o.reference}`, ref: reference || o.reference, source: 'reglement', source_key: `purchase_advance:${insertedId(aid)}`,
      project_id: site.project_id || null, place_id: site.place_id || null, userId, validate: !!settings.auto_validate,
      lines: [
        { account: settings.accounts.supplier_advance, debit: amount, partner_type: 'fournisseur', partner_id: o.supplier_id, project_id: site.project_id || null, place_id: site.place_id || null },
        { account: j.account_code, credit: amount, project_id: site.project_id || null, place_id: site.place_id || null },
      ],
    });
    await require('./appro').informAdvance(trx, o, amount, userId);
    return { advance_id: insertedId(aid), advanced_fcfa: (Number(s) || 0) + amount };
  });
}

/** Règlement fournisseur : écriture de trésorerie (fournisseur / banque, caisse ou Mobile Money). */
async function payPurchase(db, invoiceId, { date, amount, journal_id, reference }, userId) {
  const settings = await getSettings(db);
  return db.transaction(async trx => {
    const inv = await trx('purchase_invoices as i').join('suppliers as s', 's.id', 'i.supplier_id').where('i.id', invoiceId).first('i.*', 's.name as supplier_name');
    if (!inv) throw new HttpError(404, 'Facture introuvable.');
    if (inv.status !== 'validee') throw new HttpError(409, 'Validez la facture avant de la régler.');
    const [{ paid }] = await trx('purchase_payments').where({ invoice_id: inv.id }).sum({ paid: 'amount' });
    const rest = Number(inv.amount_ttc) - (Number(paid) || 0);
    if (amount > rest) throw new HttpError(400, `Le règlement dépasse le reste à payer (${rest.toLocaleString('fr-FR')} FCFA).`);
    const j = await trx('acc_journals as j').join('acc_accounts as a', 'a.id', 'j.account_id').where('j.id', journal_id).first('j.*', 'a.code as account_code');
    if (!j || !['banque', 'caisse', 'mobile'].includes(j.kind)) throw new HttpError(400, 'Choisissez un journal de trésorerie (banque, caisse, Mobile Money).');
    const [pid] = await trx('purchase_payments').insert({ invoice_id: inv.id, date, amount, journal_id, reference: reference || null, created_by: userId });
    await createEntry(trx, {
      journal: j, date, label: `Règlement ${inv.supplier_name} — ${inv.label}`, ref: reference || inv.number, source: 'reglement', source_key: `purchase_payment:${insertedId(pid)}`,
      project_id: inv.project_id, place_id: inv.place_id, userId, validate: !!settings.auto_validate,
      lines: [
        { account: settings.accounts.supplier, debit: amount, partner_type: 'fournisseur', partner_id: inv.supplier_id, project_id: inv.project_id, place_id: inv.place_id },
        { account: j.account_code, credit: amount, project_id: inv.project_id, place_id: inv.place_id },
      ],
    });
    // Facture issue de réceptions Achats & stocks : trace sur la commande et information de son émetteur.
    await require('./appro').informPayment(trx, inv, amount, rest - amount, userId);
    return { paid_fcfa: (Number(paid) || 0) + amount, remaining_fcfa: rest - amount };
  });
}

// ─── États ──────────────────────────────────────────────────
/** Lignes d'écritures d'une période (validées seulement, ou brouillons compris). */
function linesQuery(db, { from, to, includeDraft = false, fiscalYearId = null }) {
  const q = db('acc_lines as l').join('acc_entries as e', 'e.id', 'l.entry_id').join('acc_accounts as a', 'a.id', 'l.account_id');
  if (!includeDraft) q.where('e.status', 'valide');
  if (fiscalYearId) q.where('e.fiscal_year_id', fiscalYearId);
  if (from) q.where('e.date', '>=', from);
  if (to) q.where('e.date', '<=', to);
  return q;
}

/** Balance : total débit, crédit et solde par compte. */
async function trialBalance(db, opts) {
  const rows = await linesQuery(db, opts).groupBy('a.id', 'a.code', 'a.label', 'a.class')
    .select('a.code', 'a.label', 'a.class').sum({ debit: 'l.debit' }).sum({ credit: 'l.credit' }).orderBy('a.code');
  return rows.map(r => {
    const debit = Number(r.debit) || 0, credit = Number(r.credit) || 0;
    return { code: r.code, label: r.label, class: r.class, debit, credit, balance: debit - credit };
  }).filter(r => r.debit || r.credit);
}

/** Grand livre d'un compte (ou d'une racine) avec solde progressif ; report des mouvements antérieurs de l'exercice. */
async function generalLedger(db, { account, from, to, includeDraft, fiscalYearId }) {
  const base = () => linesQuery(db, { includeDraft, fiscalYearId }).where('a.code', 'like', `${account}%`);
  const [prior] = from ? await base().where('e.date', '<', from).sum({ d: 'l.debit' }).sum({ c: 'l.credit' }) : [{ d: 0, c: 0 }];
  const q = base().leftJoin('acc_journals as j', 'j.id', 'e.journal_id').leftJoin('projects as p', 'p.id', 'l.project_id');
  if (from) q.where('e.date', '>=', from);
  if (to) q.where('e.date', '<=', to);
  const rows = await q.select('l.*', 'e.date', 'e.number', 'e.status', 'e.label as entry_label', 'e.id as entry_id', 'j.code as journal_code', 'a.code as account_code', 'p.name as project_name')
    .orderBy([{ column: 'e.date' }, { column: 'e.id' }, { column: 'l.sort' }]).limit(5000);
  const names = await partnerNames(db, rows);
  let running = (Number(prior.d) || 0) - (Number(prior.c) || 0);
  const opening = running;
  return {
    opening,
    lines: rows.map(r => {
      running += Number(r.debit) - Number(r.credit);
      return {
        id: r.id, entry_id: r.entry_id, date: day(r.date), number: r.number, status: r.status, journal_code: r.journal_code, account_code: r.account_code,
        label: r.label || r.entry_label, partner_name: names[`${r.partner_type}:${r.partner_id}`] || null, project_name: r.project_name,
        debit: Number(r.debit), credit: Number(r.credit), balance: running,
      };
    }),
    closing: running,
  };
}

const sumPrefixes = (balance, prefixes, side) => balance
  .filter(b => prefixes.some(p => b.code.startsWith(p)))
  .reduce((t, b) => t + (side === 'debit' ? Math.max(0, b.balance) : side === 'credit' ? Math.max(0, -b.balance) : b.balance), 0);

/** Compte de résultat et bilan simplifiés (regroupements SYSCOHADA à faire valider). */
async function financialStatements(db, opts) {
  const tb = await trialBalance(db, opts);
  const income = INCOME_STATEMENT.map(g => {
    const raw = sumPrefixes(tb, g.prefixes);
    // Produits (sign 1) : solde créditeur, affiché positif ; charges (sign -1) : solde débiteur, affiché positif
    return { key: g.key, label: g.label, sign: g.sign, value: g.sign === 1 ? -raw : raw };
  });
  const result = -tb.filter(b => b.class >= 6 && b.class <= 8).reduce((t, b) => t + b.balance, 0);
  const actif = BALANCE_SHEET.actif.map(g => ({ key: g.key, label: g.label, value: g.side ? sumPrefixes(tb, g.prefixes, g.side) : sumPrefixes(tb, g.prefixes) }));
  const passif = BALANCE_SHEET.passif.map(g => ({ key: g.key, label: g.label, value: g.side ? sumPrefixes(tb, g.prefixes, g.side) : -sumPrefixes(tb, g.prefixes) }));
  passif.push({ key: 'resultat', label: 'Résultat de l’exercice (en cours)', value: result });
  return {
    income, result,
    revenue: -sumPrefixes(tb, ['70']),
    actif, passif,
    total_actif: actif.reduce((t, g) => t + g.value, 0), total_passif: passif.reduce((t, g) => t + g.value, 0),
  };
}

/** TVA par mois : collectée (443) et récupérable (445), à payer ou crédit. */
async function vatReport(db, opts) {
  const rows = await linesQuery(db, opts).where(q => q.where('a.code', 'like', '443%').orWhere('a.code', 'like', '445%')).select('a.code', 'e.date', 'l.debit', 'l.credit');
  const months = {};
  for (const r of rows) {
    const m = day(r.date).slice(0, 7);
    months[m] ||= { month: m, collected: 0, deductible: 0 };
    if (r.code.startsWith('443')) months[m].collected += Number(r.credit) - Number(r.debit);
    else months[m].deductible += Number(r.debit) - Number(r.credit);
  }
  return Object.values(months).sort((a, b) => a.month.localeCompare(b.month)).map(m => ({ ...m, due: m.collected - m.deductible }));
}

/**
 * Marge par axe analytique : programmes, puis lieux (siège, bureaux, dépôts) ; produits (classe 7) et charges
 * (classe 6) affectés à chacun.
 */
async function projectMargins(db, opts) {
  const rows = await linesQuery(db, opts).leftJoin('projects as p', 'p.id', 'l.project_id').leftJoin('places as pl', 'pl.id', 'l.place_id').whereIn('a.class', [6, 7])
    .groupBy('l.project_id', 'p.name', 'l.place_id', 'pl.name', 'a.class').select('l.project_id', 'p.name', 'l.place_id', 'pl.name as place_name', 'a.class').sum({ d: 'l.debit' }).sum({ c: 'l.credit' });
  const by = {};
  for (const r of rows) {
    const k = r.project_id ? `p${r.project_id}` : r.place_id ? `l${r.place_id}` : 'x';
    by[k] ||= {
      project_id: r.project_id || null, place_id: r.project_id ? null : r.place_id || null, kind: r.project_id ? 'programme' : r.place_id ? 'lieu' : null,
      name: r.project_id ? r.name : r.place_id ? r.place_name : 'Non affecté', produits: 0, charges: 0,
    };
    if (r.class === 7) by[k].produits += Number(r.c) - Number(r.d);
    else by[k].charges += Number(r.d) - Number(r.c);
  }
  return Object.values(by).map(p => ({ ...p, marge: p.produits - p.charges, taux: p.produits ? Math.round(((p.produits - p.charges) / p.produits) * 1000) / 10 : null }))
    .sort((a, b) => b.produits - a.produits);
}

/** Soldes par tiers (clients ou fournisseurs). */
async function partnerBalances(db, kind, opts) {
  const rows = await linesQuery(db, opts).where('l.partner_type', kind).groupBy('l.partner_id').select('l.partner_id').sum({ d: 'l.debit' }).sum({ c: 'l.credit' });
  const names = await partnerNames(db, rows.map(r => ({ partner_type: kind, partner_id: r.partner_id })));
  return rows.map(r => ({ partner_id: r.partner_id, name: names[`${kind}:${r.partner_id}`] || `#${r.partner_id}`, debit: Number(r.d), credit: Number(r.c), balance: Number(r.d) - Number(r.c) }))
    .filter(r => r.balance).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
}

/** Soldes des comptes de trésorerie (journaux banque, caisse, Mobile Money). */
async function treasury(db, opts) {
  const journals = await db('acc_journals as j').join('acc_accounts as a', 'a.id', 'j.account_id').whereIn('j.kind', ['banque', 'caisse', 'mobile']).where('j.active', true)
    .select('j.id', 'j.code', 'j.label', 'j.kind', 'a.code as account_code');
  const out = [];
  for (const j of journals) {
    const [all] = await linesQuery(db, opts).where('a.code', j.account_code).sum({ d: 'l.debit' }).sum({ c: 'l.credit' });
    out.push({ ...j, balance: (Number(all.d) || 0) - (Number(all.c) || 0) });
  }
  return out;
}

/** Export pour Sage (format paramétrable) : une ligne par ligne d'écriture validée. */
async function sageExport(db, { from, to }) {
  const settings = await getSettings(db);
  const { separator: sep, date_format: fmt, decimal, header } = settings.sage;
  const rows = await linesQuery(db, { from, to }).join('acc_journals as j', 'j.id', 'e.journal_id')
    .select('l.*', 'e.date', 'e.number', 'e.label as entry_label', 'e.ref', 'j.code as journal_code', 'a.code as account_code')
    .orderBy([{ column: 'e.date' }, { column: 'e.number' }, { column: 'l.sort' }]);
  const [clients, employees] = await Promise.all([
    db('leads').whereNotNull('client_code').select('id', 'client_code'),
    db.schema.hasTable('employees').then(has => (has ? db('employees').select('id', 'matricule') : [])),
  ]);
  const clientCode = Object.fromEntries(clients.map(c => [c.id, c.client_code]));
  const matricule = Object.fromEntries(employees.map(e => [e.id, e.matricule]));
  const tiers = l => (l.partner_type === 'client' ? clientCode[l.partner_id] || `C${l.partner_id}` : l.partner_type === 'fournisseur' ? `F${String(l.partner_id).padStart(5, '0')}` : l.partner_type === 'employe' ? matricule[l.partner_id] || `E${l.partner_id}` : '');
  const cell = v => { const s = v == null ? '' : String(v); return /[";\n,]/.test(s) || s.includes(sep) ? `"${s.replace(/"/g, '""')}"` : s; };
  const money = n => (n ? String(n).replace('.', decimal) : '');
  const lines = rows.map(l => [l.journal_code, sageDate(day(l.date), fmt), l.number, l.account_code, tiers(l), (l.label || l.entry_label).slice(0, 69), money(Number(l.debit)), money(Number(l.credit)), l.ref || ''].map(cell).join(sep));
  const head = ['Journal', 'Date', 'Piece', 'Compte general', 'Compte tiers', 'Libelle', 'Debit', 'Credit', 'Reference'].join(sep);
  return { count: rows.length, csv: `﻿${header ? `${head}\n` : ''}${lines.join('\n')}\n` };
}

/** Génère les à-nouveaux de l'exercice suivant : soldes des classes 1 à 5, résultat en 131 / 139. */
async function openingFromPrevious(db, { fromYearId, toYearId, userId }) {
  const [from, to] = await Promise.all([db('acc_fiscal_years').where({ id: fromYearId }).first(), db('acc_fiscal_years').where({ id: toYearId }).first()]);
  if (!from || !to) throw new HttpError(404, 'Exercice introuvable.');
  if (await db('acc_entries').where({ source_key: `opening:${to.id}` }).first()) throw new HttpError(409, 'Les à-nouveaux de cet exercice existent déjà.');
  const tb = await trialBalance(db, { fiscalYearId: from.id });
  const lines = tb.filter(b => b.class <= 5 && b.balance).map(b => ({ account: b.code, debit: b.balance > 0 ? b.balance : 0, credit: b.balance < 0 ? -b.balance : 0, label: `À-nouveau ${b.code}` }));
  const result = -tb.filter(b => b.class >= 6 && b.class <= 8).reduce((t, b) => t + b.balance, 0);
  if (result) lines.push(result > 0 ? { account: '131', credit: result, label: 'Résultat de l’exercice précédent (bénéfice)' } : { account: '139', debit: -result, label: 'Résultat de l’exercice précédent (perte)' });
  return db.transaction(trx => createEntry(trx, {
    journal: 'AN', date: day(to.start_date), label: `À-nouveaux ${to.label} (reprise de ${from.label})`, source: 'an', source_key: `opening:${to.id}`, lines, userId,
  }));
}

// Familles de charges pour le tableau de bord
const CHARGE_GROUPS = [
  ['achats', 'Achats et matériaux', ['60']], ['sous_traitance', 'Sous-traitance et services', ['61', '62', '63']],
  ['personnel', 'Personnel', ['66']], ['impots', 'Impôts et taxes', ['64']], ['financier', 'Frais financiers et dotations', ['65', '67', '68', '69']],
];

/**
 * Évolution mois par mois sur les 12 derniers mois : produits, charges, résultat, encaissements et décaissements
 * de trésorerie, solde de trésorerie en fin de mois ; plus la répartition des charges. Brouillons compris.
 */
async function monthlySeries(db, now = new Date()) {
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getFullYear(), now.getMonth() - i, 1));
    months.push({ month: d.toISOString().slice(0, 7), produits: 0, charges: 0, resultat: 0, encaissements: 0, decaissements: 0, tresorerie: 0 });
  }
  const by = Object.fromEntries(months.map(m => [m.month, m]));
  const first = `${months[0].month}-01`;
  const rows = await linesQuery(db, { includeDraft: true }).select('a.code', 'a.class', 'e.date', 'l.debit', 'l.credit', 'e.source');
  const treasuryCodes = new Set((await db('acc_journals as j').join('acc_accounts as a', 'a.id', 'j.account_id').whereIn('j.kind', ['banque', 'caisse', 'mobile']).pluck('a.code')));
  const groups = Object.fromEntries(CHARGE_GROUPS.map(([k, label]) => [k, { key: k, label, value: 0 }]));
  let opening = 0;
  for (const r of rows) {
    const date = day(r.date);
    const debit = Number(r.debit), credit = Number(r.credit);
    if (treasuryCodes.has(r.code)) {
      if (date < first) opening += debit - credit;
      else if (by[date.slice(0, 7)]) { by[date.slice(0, 7)].encaissements += debit; by[date.slice(0, 7)].decaissements += credit; }
    }
    const m = by[date.slice(0, 7)];
    if (!m) continue;
    if (r.class === 7) m.produits += credit - debit;
    if (r.class === 6) {
      m.charges += debit - credit;
      const g = CHARGE_GROUPS.find(([, , p]) => p.some(x => r.code.startsWith(x)));
      if (g) groups[g[0]].value += debit - credit;
    }
  }
  let running = opening;
  for (const m of months) { m.resultat = m.produits - m.charges; running += m.encaissements - m.decaissements; m.tresorerie = running; }
  return { months, charges: Object.values(groups).filter(g => g.value > 0).sort((a, b) => b.value - a.value) };
}

/** Tableau de bord comptable (ERP › Comptabilité, repris par la vue Direction) : exercice en cours, brouillons compris. */
async function dashboard(db) {
  const today = isoDay(new Date());
  const fy = await fiscalYearFor(db, today);
  const opts = { includeDraft: true, fiscalYearId: fy?.id || -1 };
  const [cash, statements, clients, suppliers, drafts, margins, vat, series] = await Promise.all([
    treasury(db, { includeDraft: true }), financialStatements(db, opts), partnerBalances(db, 'client', opts), partnerBalances(db, 'fournisseur', opts),
    db('acc_entries').where({ status: 'brouillon' }).count({ n: '*' }), projectMargins(db, opts), vatReport(db, opts), monthlySeries(db),
  ]);
  return {
    fiscal_year: fy ? { ...fy, start_date: isoDay(fy.start_date), end_date: isoDay(fy.end_date) } : null,
    treasury: cash, treasury_total: cash.reduce((t, j) => t + j.balance, 0),
    revenue: statements.revenue, result: statements.result,
    receivables: clients.filter(c => c.balance > 0).reduce((t, c) => t + c.balance, 0),
    advances: -clients.filter(c => c.balance < 0).reduce((t, c) => t + c.balance, 0),
    payables: -suppliers.filter(s => s.balance < 0).reduce((t, s) => t + s.balance, 0),
    drafts: Number(drafts[0].n), margins, vat_due: vat.reduce((t, m) => t + m.due, 0), vat_months: vat,
    series: series.months, charges: series.charges,
  };
}

module.exports = { payOrderAdvance, applyOrderAdvances,
  dashboard,
  getSettings, saveSettings, fiscalYearFor, assertWritable, createEntry, validateEntry, updateDraft, deleteDraft, reverseEntry, entryDetail,
  syncAutoEntries, pendingSync, tick, treasuryStatus, treasuryTick, nextPurchaseNumber, validatePurchase, payPurchase,
  trialBalance, generalLedger, financialStatements, monthlySeries, vatReport, projectMargins, partnerBalances, treasury, sageExport, openingFromPrevious, linesQuery,
  searchPartners, assertLinePartners, syscohadaMissing, importSyscohadaPlan, supplierCode,
};
