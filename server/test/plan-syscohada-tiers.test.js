/**
 * ERP › Comptabilité (demande du client du 27/11) : import du plan SYSCOHADA révisé complet depuis Plan comptable
 * (comptes absents seulement, rien de renommé ni supprimé) et colonne « Compte tiers » dans la saisie des écritures
 * (tiers obligatoire et de la bonne famille sur les comptes de tiers 40, 41 et 42).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, login, createUser } = require('./helpers');
const { SYSCOHADA_FULL_PLAN } = require('../src/lib/syscohadaPlan');

let db, app, comptable, commercial, od, clientId, supplier, employeeId;
const C = '/api/admin/erp/compta';
const year = new Date().getFullYear();
const idOf = r => (typeof r === 'object' ? r.id : r);

before(async () => {
  ({ db, app } = await setup());
  comptable = await login(app, await createUser(db, 'comptable'), 'motdepasse-test-123');
  commercial = await login(app, await createUser(db, 'commercial'), 'motdepasse-test-123');
  await comptable.post(`${C}/fiscal-years`).send({ label: String(year), start_date: `${year}-01-01`, end_date: `${year}-12-31` });
  od = (await db('acc_journals').where({ code: 'OD' }).first()).id;
  clientId = idOf((await db('leads').insert({ name: 'Koné Awa', phone: '0701020304', client_code: 'SIIPAF-2026-0901' }))[0]);
  supplier = (await comptable.post(`${C}/suppliers`).send({ name: 'Ciments du Sud', kind: 'fournisseur', expense_account: '621100' })).body;
  employeeId = idOf((await db('employees').insert({ matricule: 'EMP-0901', last_name: 'Yao', first_name: 'Paul', job_title: 'Comptable', hire_date: `${year}-01-02`, base_salary: 400000 }))[0]);
});
after(() => db.destroy());

test('plan complet : numéros valides, uniques, chacun rattaché à un compte parent du plan', () => {
  const codes = SYSCOHADA_FULL_PLAN.map(([c]) => c);
  assert.ok(codes.length > 1400);
  assert.equal(new Set(codes).size, codes.length);
  const set = new Set(codes);
  for (const [code, label] of SYSCOHADA_FULL_PLAN) {
    assert.match(code, /^[1-9]\d{1,11}$/);
    assert.ok(label.length >= 2 && label.length <= 160, code);
    if (code.length > 2) assert.ok([...Array(code.length - 2).keys()].some(i => set.has(code.slice(0, i + 2))), `parent de ${code}`);
  }
  // Repères du SYSCOHADA révisé
  const label = Object.fromEntries(SYSCOHADA_FULL_PLAN);
  assert.equal(label['55'], 'Instruments de monnaie électronique');
  assert.equal(label['4233'], 'Personnel, avis à tiers détenteur');
  assert.equal(label['211'], 'Frais de développement');
});

test('import du plan SYSCOHADA : aperçu, ajout des seuls comptes absents, aucun renommage, réimport sans effet', async () => {
  assert.equal((await commercial.get(`${C}/accounts/syscohada`)).status, 403);
  // Un compte SIIPAF renommé par le comptable garde son intitulé
  await db('acc_accounts').where({ code: '311' }).update({ label: 'Terrains acquis pour la revente (SIIPAF)' });
  const before = await db('acc_accounts').count({ n: '*' }).first();
  let res = await comptable.get(`${C}/accounts/syscohada`);
  assert.equal(res.status, 200);
  assert.equal(res.body.total, SYSCOHADA_FULL_PLAN.length);
  assert.ok(res.body.missing > 1000, `manquants : ${res.body.missing}`);
  assert.ok(res.body.preview.length > 0 && res.body.preview.length <= 40);
  assert.equal(Object.values(res.body.by_class).reduce((t, n) => t + n, 0), res.body.missing);
  const missing = res.body.missing;

  res = await comptable.post(`${C}/accounts/syscohada`);
  assert.equal(res.status, 200);
  assert.equal(res.body.created, missing);
  const after = await db('acc_accounts').count({ n: '*' }).first();
  assert.equal(Number(after.n), Number(before.n) + missing);
  assert.equal((await db('acc_accounts').where({ code: '311' }).first()).label, 'Terrains acquis pour la revente (SIIPAF)');
  const a = await db('acc_accounts').where({ code: '4212' }).first();
  assert.equal(a.class, 4);
  assert.equal(a.partner_kind, 'employe');
  assert.ok(a.system && a.active);
  assert.equal((await db('acc_accounts').where({ code: '4012' }).first()).partner_kind, 'fournisseur');

  // Réimport : plus rien à ajouter ; la liste du plan renvoie tous les comptes
  assert.equal((await comptable.get(`${C}/accounts/syscohada`)).body.missing, 0);
  assert.equal((await comptable.post(`${C}/accounts/syscohada`)).body.created, 0);
  assert.equal((await comptable.get(`${C}/accounts`)).body.length, Number(after.n));
});

test('compte tiers : recherche par code ou nom, filtrée par famille', async () => {
  let res = await comptable.get(`${C}/partners?q=SIIPAF-2026-0901`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map(p => [p.type, p.code, p.name]), [['client', 'SIIPAF-2026-0901', 'Koné Awa']]);
  res = await comptable.get(`${C}/partners?q=F${String(supplier.id).padStart(5, '0')}&kind=fournisseur`);
  assert.deepEqual(res.body.map(p => [p.type, p.id, p.name]), [['fournisseur', supplier.id, 'Ciments du Sud']]);
  res = await comptable.get(`${C}/partners?q=Yao&kind=employe`);
  assert.deepEqual(res.body.map(p => [p.type, p.code]), [['employe', 'EMP-0901']]);
  res = await comptable.get(`${C}/partners?q=Koné&kind=fournisseur`);
  assert.equal(res.body.length, 0, 'filtré sur les fournisseurs');
  assert.equal((await commercial.get(`${C}/partners?q=a`)).status, 403);
});

test('saisie : tiers obligatoire et de la bonne famille sur les comptes de tiers, code du tiers rendu dans la fiche', async () => {
  const base = { journal_id: od, date: `${year}-04-10`, label: 'Facture de ciment' };
  let res = await comptable.post(`${C}/entries`).send({ ...base, lines: [{ account: '604', debit: 50000 }, { account: '4011', credit: 50000 }] });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Ligne 2 : le compte 4011 est un compte de tiers fournisseurs/);
  res = await comptable.post(`${C}/entries`).send({ ...base, lines: [{ account: '604', debit: 50000 }, { account: '4011', credit: 50000, partner_type: 'client', partner_id: clientId }] });
  assert.equal(res.status, 400, 'un client sur un compte fournisseur');
  res = await comptable.post(`${C}/entries`).send({ ...base, lines: [{ account: '604', debit: 50000 }, { account: '4011', credit: 50000, partner_type: 'fournisseur', partner_id: 999999 }] });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /tiers introuvable/);

  res = await comptable.post(`${C}/entries`).send({ ...base, lines: [{ account: '604', debit: 50000 }, { account: '4011', credit: 50000, partner_type: 'fournisseur', partner_id: supplier.id }] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const entryId = res.body.id;
  const l = res.body.lines.find(x => x.account_code === '4011');
  assert.equal(l.partner_code, `F${String(supplier.id).padStart(5, '0')}`);
  assert.equal(l.partner_name, 'Ciments du Sud');
  assert.equal(l.account_partner_kind, 'fournisseur');

  // Modification du brouillon : le tiers reste exigé ; avance au salarié sur 4211
  res = await comptable.patch(`${C}/entries/${entryId}`).send({ lines: [{ account: '4211', debit: 50000 }, { account: '571100', credit: 50000 }] });
  assert.equal(res.status, 400);
  res = await comptable.patch(`${C}/entries/${entryId}`).send({ lines: [{ account: '4211', debit: 50000, partner_type: 'employe', partner_id: employeeId }, { account: '571100', credit: 50000 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.lines[0].partner_code, 'EMP-0901');
  // Hors compte de tiers, le tiers reste facultatif
  res = await comptable.post(`${C}/entries`).send({ ...base, lines: [{ account: '631', debit: 1000 }, { account: '521100', credit: 1000 }] });
  assert.equal(res.status, 201);
});
