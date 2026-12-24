const db = require('../config/db');

const uid = (req) => req.user.id;

// Transferts entre bacs du stock privé (table créée automatiquement si elle n'existe pas encore)
const SQL_TRANSFERTS = `
CREATE TABLE IF NOT EXISTS transferts_stock_employe (
  id              BIGSERIAL PRIMARY KEY,
  employe_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date_transfert  DATE NOT NULL DEFAULT CURRENT_DATE,
  bac_source      SMALLINT NOT NULL CHECK (bac_source BETWEEN 1 AND 7),
  bac_destination SMALLINT NOT NULL CHECK (bac_destination BETWEEN 1 AND 7),
  quantite_kg     NUMERIC(12,3) NOT NULL CHECK (quantite_kg > 0),
  commentaire     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (bac_source <> bac_destination)
);
CREATE INDEX IF NOT EXISTS idx_transferts_stock_employe ON transferts_stock_employe(employe_id, date_transfert DESC);`;
let tableTransfertsPrete = null;
const assurerTable = () => {
  if (!tableTransfertsPrete) tableTransfertsPrete = db.query(SQL_TRANSFERTS).catch((e) => { tableTransfertsPrete = null; throw e; });
  return tableTransfertsPrete;
};
assurerTable().catch(() => {});
const N = (v) => Number(v || 0);
const EPS = 1e-9;
const aujourdhui = () => new Date().toISOString().slice(0, 10);

/**
 * Calcul du stock privé d'un employé.
 *
 *  - Chaque dépôt est un « lot » qui existe à partir de SA date de dépôt.
 *  - Les pertes et retraits consomment d'abord le bac visé (lots les plus anciens d'abord).
 *  - Les ventes de l'employé (et de ses comptes rattachés) consomment les lots, mais uniquement
 *    ceux déjà déposés à la date de la vente : une vente antérieure au premier dépôt est ignorée,
 *    et une vente du jour même du dépôt est déduite immédiatement
 *    (ex. 5 kg déposés le 1er décembre, 2 kg vendus le 1er → il reste 3 kg).
 *  - Si la vente indique des bacs, ces bacs sont consommés en priorité.
 * Fonction pure : testable sans base de données.
 */
function calculer(depots, mouvements, ventes, transferts = []) {
  const lots = depots.map((d) => ({
    id: d.id, date_depot: String(d.date_depot).slice(0, 10), type_stock: d.type_stock, poids_categorie: d.poids_categorie || null,
    bac: d.bac_numero == null ? null : Number(d.bac_numero), qte: N(d.quantite_kg), prix: N(d.prix_par_kg),
    reste: N(d.quantite_kg), perdu: 0, retire: 0, vendu: 0, created_at: d.created_at, virtuel: false, transfere_out: 0,
  }));

  const consommer = (liste, max, champ) => {
    let aPrendre = max; let total = 0;
    for (const l of liste) {
      if (aPrendre <= EPS) break;
      const pris = Math.min(l.reste, aPrendre);
      if (pris > EPS) { l.reste -= pris; l[champ] += pris; aPrendre -= pris; total += pris; }
    }
    return total;
  };

  // ajust[n] : quantité qui n'est adossée à aucun lot (stock négatif) ; ajust[0] = « sans bac ».
  // Un retrait / une perte / un transfert supérieur au stock ne bloque pas : le bac passe en négatif.
  const ajust = Array(8).fill(0);
  const deficitPerdu = Array(8).fill(0);
  const deficitRetire = Array(8).fill(0);

  // 0) transferts entre bacs : la quantité déplacée quitte les lots les plus anciens du bac de départ
  //    et devient un lot « virtuel » dans le bac d'arrivée (il garde la date de dépôt d'origine,
  //    donc les mêmes règles de date pour les ventes). Traités en premier, dans l'ordre chronologique.
  for (const t of transferts) {
    const total = N(t.quantite_kg);
    let aDeplacer = total;
    const src = Number(t.bac_source); const dst = Number(t.bac_destination);
    const sources = lots.filter((x) => x.bac === src);
    const nouveaux = [];
    for (const l of sources) {
      if (aDeplacer <= EPS) break;
      const pris = Math.min(Math.max(l.reste, 0), aDeplacer);
      if (pris > EPS) {
        l.reste -= pris; l.transfere_out += pris; aDeplacer -= pris;
        nouveaux.push({ ...l, bac: dst, qte: pris, reste: pris, perdu: 0, retire: 0, vendu: 0, virtuel: true, transfere_out: 0 });
      }
    }
    if (aDeplacer > EPS) {
      // Le bac de départ n'avait pas assez : il passe en négatif, le bac d'arrivée reçoit quand même la quantité demandée.
      ajust[src] -= aDeplacer;
      const modele = sources[sources.length - 1] || {};
      nouveaux.push({
        id: `transfert-${t.id}`, date_depot: String(t.date_transfert || '').slice(0, 10), type_stock: modele.type_stock || 'silure', poids_categorie: modele.poids_categorie || null,
        bac: dst, qte: aDeplacer, prix: modele.prix || 0, reste: aDeplacer, perdu: 0, retire: 0, vendu: 0, created_at: null, virtuel: true, transfere_out: 0,
      });
    }
    lots.push(...nouveaux);
  }

  // 1) pertes et retraits : pris dans le bac visé ; ce qui dépasse le stock du bac le rend négatif
  for (const m of mouvements) {
    const champ = m.type === 'perte' ? 'perdu' : 'retire';
    const kg = N(m.quantite_kg);
    const bac = m.bac_numero == null ? null : Number(m.bac_numero);
    const pris = consommer(bac == null ? lots : lots.filter((l) => l.bac === bac), kg, champ);
    const manque = kg - pris;
    if (manque > EPS) {
      ajust[bac == null ? 0 : bac] -= manque;
      (champ === 'perdu' ? deficitPerdu : deficitRetire)[bac == null ? 0 : bac] += manque;
    }
  }

  // 2) ventes, dans l'ordre chronologique
  let venteEligible = 0; let venduTotal = 0; const ventesAlloc = [];
  for (const v of ventes) {
    const date = String(v.date_vente).slice(0, 10);
    const kg = N(v.kg_achetes);
    const eligibles = lots.filter((l) => l.date_depot <= date);
    if (!eligibles.length || kg <= 0) continue;
    venteEligible += kg;
    let pris = 0;
    const parts = (Array.isArray(v.bacs_repartition) ? v.bacs_repartition : []).filter((p) => p && p.bac_numero != null);
    const somme = parts.reduce((a, p) => a + N(p.quantite_kg), 0);
    if (somme > 0) {
      for (const p of parts) {
        pris += consommer(eligibles.filter((l) => l.bac === Number(p.bac_numero)), N(p.quantite_kg) * kg / somme, 'vendu');
      }
    }
    pris += consommer(eligibles, kg - pris, 'vendu');
    venduTotal += pris;
    if (pris > EPS) ventesAlloc.push({ date, kg: pris });
  }

  const somme = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
  const totaux = {
    total_kg_achete: somme(lots.filter((l) => !l.virtuel), (l) => l.qte),
    valeur_totale_achat: somme(lots.filter((l) => !l.virtuel), (l) => l.qte * l.prix),
    total_kg_perdu: somme(lots, (l) => l.perdu) + deficitPerdu.reduce((a, x) => a + x, 0),
    total_kg_retire: somme(lots, (l) => l.retire) + deficitRetire.reduce((a, x) => a + x, 0),
    total_kg_vendu: somme(lots, (l) => l.vendu),
    reste_kg: somme(lots, (l) => l.reste) + ajust.reduce((a, x) => a + x, 0),
    ventes_non_deduites_kg: Math.max(0, venteEligible - venduTotal),
  };

  const bacs_resume = [];
  for (let n = 1; n <= 7; n++) {
    const L = lots.filter((l) => l.bac === n);
    bacs_resume.push({
      bac_numero: n, kg_entre: somme(L.filter((l) => !l.virtuel), (l) => l.qte),
      kg_transfere_in: somme(L.filter((l) => l.virtuel), (l) => l.qte), kg_transfere_out: somme(L, (l) => l.transfere_out),
      kg_perdu_bac: somme(L, (l) => l.perdu) + deficitPerdu[n], kg_retire_bac: somme(L, (l) => l.retire) + deficitRetire[n],
      kg_vendu_bac: somme(L, (l) => l.vendu), kg_disponible_bac: somme(L, (l) => l.reste) + ajust[n], valeur_restante: somme(L, (l) => l.reste * l.prix) + ajust[n] * 2500,
    });
  }
  const sansBac = lots.filter((l) => l.bac == null && !l.virtuel);
  const sans_bac = { kg_entre: somme(sansBac, (l) => l.qte), kg_vendu: somme(sansBac, (l) => l.vendu), kg_disponible: somme(sansBac, (l) => l.reste) + ajust[0] };

  // Lignes « bac / type / catégorie » (même forme que la vue admin)
  const groupes = new Map();
  for (const l of lots.filter((x) => x.bac != null)) {
    const k = `${l.bac}|${l.type_stock}|${l.poids_categorie || ''}`;
    if (!groupes.has(k)) groupes.set(k, []);
    groupes.get(k).push(l);
  }
  const rows = [...groupes.values()].map((G) => {
    const dernier = [...G].sort((a, b) => (a.date_depot < b.date_depot ? 1 : a.date_depot > b.date_depot ? -1 : 0)).at(0);
    const res = bacs_resume[G[0].bac - 1];
    return {
      bac_numero: G[0].bac, type_stock: G[0].type_stock, poids_categorie: G[0].poids_categorie,
      kg_total: somme(G, (l) => l.qte), kg_vendu_ligne: somme(G, (l) => l.vendu), kg_disponible_ligne: somme(G, (l) => l.reste),
      kg_disponible_bac: res.kg_disponible_bac, kg_perdu_bac: res.kg_perdu_bac, kg_retire_bac: res.kg_retire_bac, kg_vendu_bac: res.kg_vendu_bac,
      valeur_restante_bac: res.valeur_restante, dernier_prix: dernier.prix, dernier_depot: dernier.date_depot, dernier_depot_kg: dernier.qte, nb_depots: G.length,
    };
  }).sort((a, b) => a.bac_numero - b.bac_numero || (a.dernier_depot < b.dernier_depot ? 1 : -1));

  const types = new Map();
  for (const l of lots.filter((x) => !x.virtuel)) {
    const k = `${l.type_stock}|${l.poids_categorie || ''}`;
    const t = types.get(k) || { type_stock: l.type_stock, poids_categorie: l.poids_categorie, total_achete: 0, kg: 0, dernier_prix: 0 };
    t.total_achete += l.qte; t.kg = t.total_achete; t.dernier_prix = l.prix; types.set(k, t);
  }

  return { totaux, lots, rows, bacs_resume, sans_bac, par_type: [...types.values()], ventesAlloc };
}

async function charger(emp) {
  await assurerTable();
  const [dep, mov, ventes, trans] = await Promise.all([
    db.query(`SELECT id, date_depot::text AS date_depot, quantite_kg, prix_par_kg, type_stock, poids_categorie, bac_numero, note, created_at
              FROM stocks_employe WHERE employe_id = $1 ORDER BY date_depot ASC, created_at ASC, id ASC`, [emp]),
    db.query(`SELECT id, type, quantite_kg, bac_numero, date_mouvement::text AS date_mouvement
              FROM mouvements_stock_employe WHERE employe_id = $1 AND type IN ('perte','retrait')
              ORDER BY date_mouvement ASC, created_at ASC, id ASC`, [emp]),
    db.query(`SELECT cv.kg_achetes, vj.date_vente::text AS date_vente, cv.bacs_repartition
              FROM clients_vente cv JOIN ventes_journees vj ON vj.id = cv.journee_id
              WHERE (cv.caisse_attribution_id = $1 OR (cv.caisse_attribution_id IS NULL AND vj.employe_id = $1))
              ORDER BY vj.date_vente ASC, cv.heure_approx ASC NULLS LAST, cv.created_at ASC`, [emp]),
    db.query(`SELECT id, date_transfert::text AS date_transfert, bac_source, bac_destination, quantite_kg
              FROM transferts_stock_employe WHERE employe_id = $1 ORDER BY date_transfert ASC, created_at ASC, id ASC`, [emp]),
  ]);
  const calc = calculer(dep.rows, mov.rows, ventes.rows, trans.rows);
  calc.mouvements = mov.rows;
  return calc;
}

const erreur = (res, nom, e, msg = 'Erreur serveur') => { console.error(`stockEmploye.${nom}:`, e); return res.status(500).json({ message: msg }); };

exports.calculer = calculer;

exports.resume = async (req, res) => {
  try { const c = await charger(uid(req)); res.json({ totaux: c.totaux, par_type: c.par_type }); }
  catch (e) { erreur(res, 'resume', e); }
};

exports.bacs = async (req, res) => {
  try {
    const c = await charger(uid(req));
    res.json({ bacs: c.rows, bacs_resume: c.bacs_resume, sans_bac: c.sans_bac, par_type: c.par_type, totaux: c.totaux });
  } catch (e) { erreur(res, 'bacs', e); }
};

exports.list = async (req, res) => {
  try {
    const r = await db.query('SELECT *, date_depot::text AS date_depot, (quantite_kg * prix_par_kg) AS valeur_totale FROM stocks_employe WHERE employe_id = $1 ORDER BY stocks_employe.date_depot DESC, stocks_employe.created_at DESC', [uid(req)]);
    res.json(r.rows);
  } catch (e) { erreur(res, 'list', e); }
};

exports.add = async (req, res) => {
  const { date_depot, quantite_kg, type_stock, poids_categorie, bac_numero, note, reduction_pct } = req.body;
  const reduction = reduction_pct === undefined || reduction_pct === null || reduction_pct === '' ? 0 : Number(reduction_pct);
  if (!Number.isFinite(reduction) || reduction < 0 || reduction > 100) return res.status(400).json({ message: 'La réduction doit être comprise entre 0 et 100 %.' });
  if (!type_stock || !Number(quantite_kg) || Number(quantite_kg) <= 0) return res.status(400).json({ message: 'Type et quantité positive requis' });
  if (date_depot && !/^\d{4}-\d{2}-\d{2}$/.test(String(date_depot))) return res.status(400).json({ message: 'Date invalide' });
  try {
    const id = uid(req);
    const brut = Number(quantite_kg);
    const net = Math.round(brut * (1 - reduction / 100) * 1000) / 1000;
    if (!(net > 0)) return res.status(400).json({ message: 'La quantité nette après réduction doit être supérieure à 0.' });
    const p = await db.query(`SELECT prix_par_kg FROM prix_stock_employe WHERE employe_id=$1 AND type_stock=$2 AND COALESCE(poids_categorie,'')=$3`, [id, type_stock, poids_categorie || '']);
    const prix = Number(p.rows[0]?.prix_par_kg || 2500);
    const r = await db.query(
      'INSERT INTO stocks_employe(employe_id,date_depot,quantite_kg,prix_par_kg,type_stock,poids_categorie,bac_numero,note,reduction_pct,quantite_brute_kg) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
      [id, date_depot || aujourdhui(), net, prix, type_stock, poids_categorie || null, bac_numero || null, note || null, reduction, brut]);
    res.status(201).json({ message: 'Dépôt ajouté à votre stock privé', depot: r.rows[0] });
  } catch (e) { erreur(res, 'add', e); }
};

exports.movement = async (req, res) => {
  const { type, quantite_kg, bac_numero, type_stock, poids_categorie, date_mouvement, commentaire } = req.body;
  if (!['retrait', 'perte'].includes(type) || !Number(quantite_kg) || Number(quantite_kg) <= 0) return res.status(400).json({ message: 'Mouvement ou quantité invalide' });
  if (date_mouvement && !/^\d{4}-\d{2}-\d{2}$/.test(String(date_mouvement))) return res.status(400).json({ message: 'Date invalide' });
  try {
    const kg = Number(quantite_kg);
    const r = await db.query(
      'INSERT INTO mouvements_stock_employe(employe_id,type,quantite_kg,bac_numero,type_stock,poids_categorie,date_mouvement,commentaire) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [uid(req), type, quantite_kg, bac_numero || null, type_stock || null, poids_categorie || null, date_mouvement || aujourdhui(), commentaire || null]);
    res.status(201).json({ message: 'Mouvement enregistré dans votre stock privé', mouvement: r.rows[0] });
  } catch (e) { erreur(res, 'movement', e); }
};

exports.history = async (req, res) => {
  try {
    const [s, m] = await Promise.all([
      db.query("SELECT *, date_depot::text AS date_depot, (quantite_kg * prix_par_kg) AS valeur_totale, 'depot' AS type_mouvement FROM stocks_employe WHERE employe_id=$1", [uid(req)]),
      db.query("SELECT *, date_mouvement::text AS date_mouvement, type AS type_mouvement FROM mouvements_stock_employe WHERE employe_id=$1 AND type IN ('perte','retrait')", [uid(req)]),
    ]);
    res.json([...s.rows, ...m.rows].sort((a, b) => String(b.date_depot || b.date_mouvement).localeCompare(String(a.date_depot || a.date_mouvement))));
  } catch (e) { erreur(res, 'history', e); }
};

// Graphique privé : cumul du stock (dépôts − pertes − retraits − ventes déduites), filtré par période personnelle si activée.
exports.graphique = async (req, res) => {
  try {
    const emp = uid(req);
    let start = null; let end = null; let baseStock = 0;
    const cfg = await db.query('SELECT periode_active, periode_id FROM dashboard_periode_config_employe WHERE employe_id=$1', [emp]);
    const active = Boolean(cfg.rows[0]?.periode_active);
    const choisie = active ? (req.query.periode_id || cfg.rows[0]?.periode_id) : req.query.periode_id;
    if (active && !choisie) return res.json({ points: [] });
    if (choisie) {
      const p = await db.query('SELECT date_debut::text AS date_debut, date_fin::text AS date_fin, stock_depart_kg FROM periodes_dashboard_employe WHERE id=$1 AND employe_id=$2', [choisie, emp]);
      if (!p.rows.length) return res.status(404).json({ message: 'Période introuvable' });
      start = p.rows[0].date_debut; end = p.rows[0].date_fin || aujourdhui(); baseStock = Number(p.rows[0].stock_depart_kg || 0);
    }
    const c = await charger(emp);
    const evenements = [
      ...c.lots.map((l) => ({ date: l.date_depot, delta: l.qte })),
      ...c.mouvements.map((m) => ({ date: String(m.date_mouvement).slice(0, 10), delta: -N(m.quantite_kg) })),
      ...c.ventesAlloc.map((v) => ({ date: v.date, delta: -v.kg })),
    ].filter((e) => (!start || e.date >= String(start).slice(0, 10)) && (!end || e.date <= String(end).slice(0, 10)));
    const parJour = new Map();
    evenements.forEach((e) => parJour.set(e.date, (parJour.get(e.date) || 0) + e.delta));
    let cumul = baseStock; const points = [];
    if (start && baseStock > 0) points.push({ date: String(start).slice(0, 10), reste_kg: baseStock });
    for (const jour of [...parJour.keys()].sort()) {
      cumul += parJour.get(jour);
      if (points.length && points[points.length - 1].date === jour) points[points.length - 1].reste_kg = cumul;
      else points.push({ date: jour, reste_kg: cumul });
    }
    res.json({ points, periode_active: active, date_debut: start, date_fin: end });
  } catch (e) { erreur(res, 'graphique', e, 'Graphique privé indisponible'); }
};

exports.prix = async (req, res) => {
  try { const r = await db.query('SELECT * FROM prix_stock_employe WHERE employe_id=$1 ORDER BY type_stock,poids_categorie', [uid(req)]); res.json(r.rows); }
  catch (e) { erreur(res, 'prix', e, 'Prix indisponibles'); }
};

exports.updatePrix = async (req, res) => {
  const { type_stock, poids_categorie, nouveau_prix } = req.body;
  if (!type_stock || !Number(nouveau_prix) || Number(nouveau_prix) <= 0) return res.status(400).json({ message: 'Type et prix valide requis' });
  try {
    const r = await db.query(
      'INSERT INTO prix_stock_employe(employe_id,type_stock,poids_categorie,prix_par_kg) VALUES($1,$2,$3,$4) ON CONFLICT(employe_id,type_stock,poids_categorie) DO UPDATE SET prix_par_kg=$4,updated_at=NOW() RETURNING *',
      [uid(req), type_stock, poids_categorie || '', nouveau_prix]);
    res.json({ message: 'Prix privé mis à jour', prix: r.rows[0] });
  } catch (e) { erreur(res, 'updatePrix', e, 'Modification prix impossible'); }
};

exports.deleteDepot = async (req, res) => {
  try {
    const r = await db.query('DELETE FROM stocks_employe WHERE id=$1 AND employe_id=$2 RETURNING id', [req.params.id, uid(req)]);
    if (!r.rowCount) return res.status(404).json({ message: 'Dépôt introuvable' });
    res.json({ message: 'Dépôt supprimé de votre stock privé' });
  } catch (e) { erreur(res, 'deleteDepot', e, 'Suppression impossible'); }
};

exports.deleteMovement = async (req, res) => {
  try {
    const r = await db.query('DELETE FROM mouvements_stock_employe WHERE id=$1 AND employe_id=$2 RETURNING id', [req.params.id, uid(req)]);
    if (!r.rowCount) return res.status(404).json({ message: 'Mouvement introuvable' });
    res.json({ message: 'Mouvement supprimé et stock recalculé' });
  } catch (e) { erreur(res, 'deleteMovement', e, 'Suppression impossible'); }
};

// ─── Transferts de stock entre bacs (stock privé) ───
exports.listTransferts = async (req, res) => {
  try {
    await assurerTable();
    const r = await db.query('SELECT *, date_transfert::text AS date_transfert FROM transferts_stock_employe WHERE employe_id = $1 ORDER BY date_transfert DESC, created_at DESC LIMIT 200', [uid(req)]);
    res.json(r.rows);
  } catch (e) { erreur(res, 'listTransferts', e, 'Impossible de charger les transferts'); }
};

exports.addTransfert = async (req, res) => {
  const src = Number(req.body.bac_source); const dst = Number(req.body.bac_destination); const kg = Number(req.body.quantite_kg);
  const commentaire = String(req.body.commentaire || '').trim();
  const date = req.body.date_transfert || aujourdhui();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return res.status(400).json({ message: 'Sélectionne une date de transfert valide.' });
  if (!Number.isInteger(src) || src < 1 || src > 7) return res.status(400).json({ message: 'Choisis le bac à retirer (1 à 7).' });
  if (!Number.isInteger(dst) || dst < 1 || dst > 7) return res.status(400).json({ message: 'Choisis le bac de destination (1 à 7).' });
  if (src === dst) return res.status(400).json({ message: 'Le bac de départ et le bac de destination doivent être différents.' });
  if (!Number.isFinite(kg) || kg <= 0) return res.status(400).json({ message: 'La quantité doit être supérieure à 0 kg.' });
  if (commentaire.length > 500) return res.status(400).json({ message: 'Le commentaire ne doit pas dépasser 500 caractères.' });
  try {
    const r = await db.query(
      'INSERT INTO transferts_stock_employe(employe_id,date_transfert,bac_source,bac_destination,quantite_kg,commentaire) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
      [uid(req), date, src, dst, kg, commentaire || null]);
    res.status(201).json({ message: `${kg} kg transférés du bac ${src} vers le bac ${dst}.`, transfert: r.rows[0] });
  } catch (e) { erreur(res, 'addTransfert', e, 'Transfert impossible'); }
};

exports.deleteTransfert = async (req, res) => {
  try {
    await assurerTable();
    const t = await db.query('SELECT * FROM transferts_stock_employe WHERE id=$1 AND employe_id=$2', [req.params.id, uid(req)]);
    if (!t.rows.length) return res.status(404).json({ message: 'Transfert introuvable.' });
    await db.query('DELETE FROM transferts_stock_employe WHERE id=$1 AND employe_id=$2', [req.params.id, uid(req)]);
    res.json({ message: 'Transfert annulé : les quantités sont revenues dans leurs bacs d’origine.' });
  } catch (e) { erreur(res, 'deleteTransfert', e, 'Annulation impossible'); }
};
